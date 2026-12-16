import { useEffect, useMemo, useRef, useState, type ElementRef } from 'react';
import {
  AccessibilityInfo,
  Animated,
  Dimensions,
  Easing,
  Keyboard,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Platform,
  Pressable,
  StatusBar,
  View,
} from 'react-native';
import { useLatest } from '../hook/stable';
import { createStyles } from '../theme/createStyles';
import type { MotionType } from '../theme/tokens';
import type { SheetProps } from '../ui/types';
import {
  SheetDragContext,
  dragOffset,
  isVerticalDrag,
  shouldDismiss,
} from './swipe';

const IOS_STATUS_BAR_FALLBACK = 44;
/** How far a `fade` sheet rises while it fades in. */
const FADE_RISE = 24;
/** Starting scale of a `scale` sheet. */
const SCALE_FROM = 0.9;
/**
 * Opening curve: a quick but soft start and a long gentle settle (the
 * curve iOS-style sheets use), instead of ease-out cubic's abrupt start.
 */
const OPEN_EASING = Easing.bezier(0.32, 0.72, 0, 1);
/** Longest a slide waits for the sheet's first layout before starting. */
const LAYOUT_WAIT_MS = 100;

/** Animated style for the sheet; `progress` goes 0 (hidden) → 1 (open). */
function sheetMotion(
  type: MotionType,
  progress: Animated.Value,
  dragY: Animated.Value,
  travel: Animated.Value
) {
  const clamp = 'clamp' as const;
  if (type === 'fade') {
    return {
      opacity: progress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, 1],
        extrapolate: clamp,
      }),
      transform: [
        {
          translateY: Animated.add(
            progress.interpolate({
              inputRange: [0, 1],
              outputRange: [FADE_RISE, 0],
              extrapolate: clamp,
            }),
            dragY
          ),
        },
      ],
    };
  }
  if (type === 'scale') {
    return {
      opacity: progress.interpolate({
        inputRange: [0, 0.5],
        outputRange: [0, 1],
        extrapolate: clamp,
      }),
      // Grow from the bottom edge so no gap opens under the sheet.
      transformOrigin: 'bottom' as const,
      transform: [
        { translateY: dragY },
        {
          scale: progress.interpolate({
            inputRange: [0, 1],
            outputRange: [SCALE_FROM, 1],
          }),
        },
      ],
    };
  }
  // Slide by exactly the sheet's height, so the whole motion is on screen
  // (sliding from the bottom of the window would spend part of it hidden
  // and make short sheets appear already moving fast).
  return {
    transform: [
      {
        translateY: Animated.add(
          Animated.multiply(Animated.subtract(1, progress), travel),
          dragY
        ),
      },
    ],
  };
}

function useReduceMotion(): boolean {
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    let mounted = true;
    AccessibilityInfo.isReduceMotionEnabled?.()
      .then((v) => mounted && setReduce(v))
      .catch(() => {});
    const sub = AccessibilityInfo.addEventListener?.(
      'reduceMotionChanged',
      setReduce
    );
    return () => {
      mounted = false;
      sub?.remove();
    };
  }, []);
  return reduce;
}

/**
 * Default bottom sheet: RN `Modal` + `Animated` only. Stays mounted until
 * the close animation finishes, then calls `onDismissed`.
 */
export function ModalSheet({
  visible,
  onRequestClose,
  onDismissed,
  children,
  tokens,
  styles: overrides,
  fixedHeight,
  bottomInset,
  topInset,
  presentation,
  modalProps,
  closeOnBackdropPress,
  swipeToClose = true,
  testID,
}: SheetProps) {
  const base = useMemo(() => createStyles(tokens), [tokens]);
  const reduceMotion = useReduceMotion();
  const progress = useRef(new Animated.Value(visible ? 1 : 0)).current;
  // How far a slide travels: the sheet's measured height once laid out,
  // the window height (safely off-screen) before that.
  const travel = useRef(
    new Animated.Value(Dimensions.get('window').height)
  ).current;
  const laidOutRef = useRef(false);
  const startOnLayoutRef = useRef<(() => void) | null>(null);
  const [mounted, setMounted] = useState(visible);
  // Mount in the same render that opens (not from an effect), so opening
  // is one commit instead of two before the animation can start.
  if (visible && !mounted) setMounted(true);
  const onDismissedRef = useLatest(onDismissed);

  const durationIn = reduceMotion ? 0 : tokens.motion.durationIn;
  const durationOut = reduceMotion ? 0 : tokens.motion.durationOut;
  const {
    type: motionType = 'slide',
    spring = false,
    springDamping = 24,
    springStiffness = 260,
  } = tokens.motion;

  // Android: lift content above the keyboard. Whether the modal window
  // resizes for the keyboard depends on the OS version and the app's
  // edge-to-edge setup, so instead of assuming either, compare the
  // keyboard's top edge with where the modal root actually ends on screen:
  // a resized window ends at the keyboard (no overlap), a full-screen one
  // ends under it. Both are screen coordinates (the modal is translucent,
  // so its window starts at the top of the screen).
  // iOS uses KeyboardAvoidingView.
  const rootRef = useRef<ElementRef<typeof View>>(null);
  const [root, setRoot] = useState<{ y: number; height: number } | null>(null);
  const [keyboardTop, setKeyboardTop] = useState<number | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'android' || !visible) return undefined;
    const show = Keyboard.addListener('keyboardDidShow', (e) =>
      setKeyboardTop(e.endCoordinates.screenY)
    );
    const hide = Keyboard.addListener('keyboardDidHide', () =>
      setKeyboardTop(null)
    );
    return () => {
      show.remove();
      hide.remove();
      setKeyboardTop(null);
    };
  }, [visible]);
  const measureRoot = () => {
    if (Platform.OS !== 'android') return;
    rootRef.current?.measureInWindow(
      (_x: number, y: number, _w: number, h: number) => {
        if (h > 0) setRoot({ y, height: h });
      }
    );
  };
  const keyboardUp = keyboardTop !== null;
  const rootHeight = root?.height ?? Dimensions.get('screen').height;
  const rootBottom = (root?.y ?? 0) + rootHeight;
  const keyboardOverlap = keyboardUp
    ? Math.max(0, rootBottom - keyboardTop)
    : 0;

  // iOS: KeyboardAvoidingView lifts the content; we only need to know the
  // keyboard is up to drop the home-indicator padding and let the sheet
  // grow. `will` events keep the layout change in step with the keyboard.
  const [iosKeyboardUp, setIosKeyboardUp] = useState(false);
  useEffect(() => {
    if (Platform.OS !== 'ios' || !visible) return undefined;
    const show = Keyboard.addListener('keyboardWillShow', () =>
      setIosKeyboardUp(true)
    );
    const hide = Keyboard.addListener('keyboardWillHide', () =>
      setIosKeyboardUp(false)
    );
    return () => {
      show.remove();
      hide.remove();
      setIosKeyboardUp(false);
    };
  }, [visible]);

  // ── swipe down to close (handle + header) ─────────────────────────────
  const dragY = useRef(new Animated.Value(0)).current;
  const sheetHeightRef = useRef(0);
  const onRequestCloseRef = useLatest(onRequestClose);
  const reduceMotionRef = useLatest(reduceMotion);
  const swipeEnabled = swipeToClose && presentation !== 'fullscreen';

  const draggingRef = useRef(false);
  const panResponder = useMemo(
    () =>
      PanResponder.create({
        // Claim on touch start. The responder system follows the React
        // tree, so a picker inside a ScrollView form has ancestors that
        // take over unclaimed touches before any move negotiation reaches
        // the header. Deeper touchables (the close button) still win
        // their own taps, and a tap that doesn't move simply settles back.
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, g) => isVerticalDrag(g.dx, g.dy),
        onPanResponderGrant: () => {
          draggingRef.current = false;
        },
        onPanResponderMove: (_, g) => {
          if (!draggingRef.current) {
            if (!isVerticalDrag(g.dx, g.dy)) return;
            draggingRef.current = true;
            Keyboard.dismiss();
          }
          dragY.setValue(dragOffset(g.dy));
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderRelease: (_, g) => {
          if (shouldDismiss(g.dy, g.vy, sheetHeightRef.current)) {
            onRequestCloseRef.current();
            return;
          }
          if (reduceMotionRef.current) {
            dragY.setValue(0);
            return;
          }
          Animated.spring(dragY, {
            toValue: 0,
            bounciness: 4,
            useNativeDriver: true,
          }).start();
        },
        onPanResponderTerminate: () => dragY.setValue(0),
      }),
    [dragY, onRequestCloseRef, reduceMotionRef]
  );
  const dragHandlers = swipeEnabled ? panResponder.panHandlers : null;

  useEffect(() => {
    if (visible) {
      dragY.setValue(0);
      if (durationIn <= 0) {
        progress.setValue(1);
        return undefined;
      }
      const slide = motionType === 'slide';
      const anim = spring
        ? Animated.spring(progress, {
            toValue: 1,
            // A sliding sheet must not overshoot (it would lift off the
            // bottom edge), and clamping an underdamped spring stops it
            // dead at full speed. At least critical damping lets it settle
            // smoothly. Fade and scale may bounce.
            damping: slide
              ? Math.max(springDamping, 2 * Math.sqrt(springStiffness))
              : springDamping,
            stiffness: springStiffness,
            mass: 1,
            overshootClamping: slide,
            useNativeDriver: true,
          })
        : Animated.timing(progress, {
            toValue: 1,
            duration: durationIn,
            easing: OPEN_EASING,
            useNativeDriver: true,
          });
      let started = false;
      const start = () => {
        if (started) return;
        started = true;
        startOnLayoutRef.current = null;
        anim.start();
      };
      // A slide needs the sheet's height first. Reopening while it is still
      // closing already has it.
      if (slide && !laidOutRef.current) {
        startOnLayoutRef.current = start;
        const fallback = setTimeout(start, LAYOUT_WAIT_MS);
        return () => {
          clearTimeout(fallback);
          startOnLayoutRef.current = null;
          anim.stop();
        };
      }
      start();
      return () => anim.stop();
    }

    const finish = () => {
      setMounted(false);
      // Next open measures again; until then a slide starts off-screen.
      laidOutRef.current = false;
      travel.setValue(Dimensions.get('window').height);
      onDismissedRef.current?.();
    };
    if (durationOut <= 0) {
      progress.setValue(0);
      finish();
      return undefined;
    }
    let cancelled = false;
    const anim = Animated.timing(progress, {
      toValue: 0,
      duration: durationOut,
      easing: Easing.in(Easing.cubic),
      useNativeDriver: true,
    });
    anim.start(({ finished }) => {
      if (finished && !cancelled) finish();
    });
    return () => {
      cancelled = true;
      anim.stop();
    };
  }, [
    visible,
    durationIn,
    durationOut,
    spring,
    springDamping,
    springStiffness,
    motionType,
    progress,
    dragY,
    travel,
    onDismissedRef,
  ]);

  // Stable node graph: a new one per render re-attaches the native
  // animation on every keystroke/selection while the sheet is open.
  // Transform and opacity only, so everything runs on the native driver.
  const motionStyle = useMemo(
    () => sheetMotion(motionType, progress, dragY, travel),
    [motionType, progress, dragY, travel]
  );
  const backdropOpacity = useMemo(
    () =>
      progress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, 1],
        extrapolate: 'clamp',
      }),
    [progress]
  );

  if (!mounted && !visible) return null;

  const fullscreen = presentation === 'fullscreen';
  // The modal draws under the status bar; fullscreen sheets clear it.
  const statusBar = Platform.OS === 'android' ? StatusBar.currentHeight : 0;
  const paddingTop = fullscreen ? (topInset ?? statusBar ?? 0) : 0;
  // The keyboard covers the bottom inset area: on Android take whichever is
  // larger; on iOS (KeyboardAvoidingView already lifts us) drop the inset.
  const sheetLayout = {
    paddingBottom: iosKeyboardUp ? 0 : Math.max(bottomInset, keyboardOverlap),
    paddingTop,
  };
  // While the keyboard is up, the 80% cap would leave the list a row or two
  // between the header and the keyboard. Let the sheet use the full height
  // below the status bar instead; it drops back when the keyboard hides.
  // The root's height is used, not the screen's, because a resized window
  // already ends at the keyboard.
  let keyboardLayout = null;
  if (!fullscreen && keyboardUp) {
    const available = rootHeight - (statusBar ?? 0);
    keyboardLayout = fixedHeight
      ? { maxHeight: undefined, height: available }
      : { maxHeight: available };
  } else if (!fullscreen && iosKeyboardUp) {
    // Fill the area KeyboardAvoidingView leaves, below the safe-area top
    // (44 pt fallback when safe-area insets aren't available).
    keyboardLayout = {
      maxHeight: undefined,
      marginTop: topInset ?? IOS_STATUS_BAR_FALLBACK,
      flexShrink: 1,
      ...(fixedHeight ? { height: undefined, flexGrow: 1 } : null),
    };
  }

  return (
    <Modal
      transparent
      visible
      animationType="none"
      statusBarTranslucent
      onRequestClose={onRequestClose}
      {...modalProps}
    >
      <View ref={rootRef} style={base.modalRoot} onLayout={measureRoot}>
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          style={base.modalRoot}
        >
          <Animated.View
            style={[
              base.backdrop,
              overrides.backdrop,
              { opacity: backdropOpacity },
            ]}
          >
            <Pressable
              style={base.modalRoot}
              onPress={closeOnBackdropPress ? onRequestClose : undefined}
              accessible={false}
              importantForAccessibility="no"
              testID={testID ? `${testID}-backdrop` : undefined}
            />
          </Animated.View>
          <Animated.View
            testID={testID ? `${testID}-sheet` : undefined}
            accessibilityViewIsModal
            onLayout={(e) => {
              const h = e.nativeEvent.layout.height;
              sheetHeightRef.current = h;
              if (h > 0) {
                travel.setValue(h);
                laidOutRef.current = true;
                startOnLayoutRef.current?.();
              }
            }}
            style={[
              base.sheet,
              fixedHeight && base.sheetFixed,
              fullscreen && base.sheetFullscreen,
              sheetLayout,
              keyboardLayout,
              motionStyle,
              overrides.sheet,
            ]}
          >
            {!fullscreen ? (
              <View
                style={base.handleArea}
                testID={testID ? `${testID}-handle` : undefined}
                {...dragHandlers}
              >
                <View style={[base.handle, overrides.handle]} />
              </View>
            ) : null}
            <SheetDragContext.Provider value={dragHandlers}>
              {children}
            </SheetDragContext.Provider>
          </Animated.View>
        </KeyboardAvoidingView>
      </View>
    </Modal>
  );
}

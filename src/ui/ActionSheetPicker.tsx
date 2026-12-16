import {
  forwardRef,
  useImperativeHandle,
  useMemo,
  useRef,
  type ReactElement,
  type Ref,
} from 'react';
import type { PickerState } from '../hook/types';
import { Text, View } from 'react-native';
import type { KeyValueItem, Row, ValueType } from '../core/types';
import { useActionSheetPicker } from '../hook/useActionSheetPicker';
import { useResolvedTheme } from '../theme/context';
import { createStyles } from '../theme/createStyles';
import type { PickerStrings } from '../theme/strings';
import { ModalSheet } from '../sheet/ModalSheet';
import { SheetContent } from './SheetContent';
import { Trigger } from './Trigger';
import { useAutoInsets } from './useAutoInsets';
import type {
  ActionSheetPickerHandle,
  ActionSheetPickerProps,
  MultiActionSheetPickerProps,
  PickerUIProps,
  SingleActionSheetPickerProps,
} from './types';

const MAX_TRIGGER_LABELS = 3;

interface FrozenContent<T> {
  rows: Row<T>[];
  query: string;
  selectedKeys: ReadonlySet<string>;
  element: ReactElement;
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>) {
  if (a === b) return true;
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

/** Display label of one selected row (group prefix when enabled). */
function makeRowLabel<T>(
  ui: PickerUIProps<T>,
  resolveRow: (valueKey: string) => Row<T> | undefined
): (row: Row<T>) => string {
  const separator = ui.parentLabelSeparator ?? ' › ';
  return (row) => {
    if (!ui.showParentLabel || row.parentKey === null) return row.label;
    const parent = resolveRow(row.parentKey);
    return parent ? `${parent.label}${separator}${row.label}` : row.label;
  };
}

function triggerText<T>(
  rows: Row<T>[],
  multiple: boolean,
  ui: PickerUIProps<T>,
  strings: PickerStrings,
  rowLabel: (row: Row<T>) => string
): string {
  if (!rows.length) return '';
  if (ui.formatSelected) return ui.formatSelected(rows);
  if (!multiple) return rows[0] ? rowLabel(rows[0]) : '';
  if (ui.multipleDisplay === 'count') return strings.selectedCount(rows.length);
  const shown = rows.slice(0, MAX_TRIGGER_LABELS).map(rowLabel);
  const rest = rows.length - shown.length;
  return rest > 0
    ? `${shown.join(', ')} ${strings.more(rest)}`
    : shown.join(', ');
}

function ActionSheetPickerInner<T, V extends ValueType>(
  props: ActionSheetPickerProps<T, V>,
  ref: Ref<ActionSheetPickerHandle>
) {
  const picker = useActionSheetPicker<T, V>(props);
  const theme = useResolvedTheme(props);
  const { tokens, strings, styles } = theme;
  const base = useMemo(() => createStyles(tokens), [tokens]);
  // Measured outside the Modal, where the app's SafeAreaProvider is.
  const insets = useAutoInsets();

  useImperativeHandle(
    ref,
    () => ({
      open: picker.open,
      close: picker.close,
      focus: picker.open,
      clear: picker.clear,
    }),
    [picker.open, picker.close, picker.clear]
  );

  const {
    label,
    required,
    error,
    invalid,
    loading = false,
    testID,
    renderTrigger,
  } = props;
  const placeholder = props.placeholder ?? strings.placeholder;
  const rowLabel = makeRowLabel(props, picker.resolveRow);
  const text = triggerText(
    picker.selectedRows,
    picker.isMultiple,
    props,
    strings,
    rowLabel
  );
  const hasError = Boolean(error) || invalid === true;
  const Sheet = theme.Sheet ?? ModalSheet;
  const presentation = props.presentation ?? 'sheet';

  // While the sheet animates closed, keep showing what it showed when open.
  // Closing clears the query (`clearOnClose`), which would otherwise
  // re-filter and remount the whole list during the close animation. Only a
  // selection change (e.g. the row just picked) re-renders, still with the
  // frozen rows.
  const frozen = useRef<FrozenContent<T> | null>(null);
  const contentFor = (p: PickerState<T>) => (
    <SheetContent
      picker={p}
      ui={props}
      theme={theme}
      base={base}
      title={props.title ?? label ?? strings.title}
      loading={loading}
      loadingMore={props.pagination?.loadingMore ?? false}
      fill={picker.searchable || presentation === 'fullscreen'}
      testID={testID}
    />
  );
  let content: ReactElement;
  const last = frozen.current;
  if (picker.isOpen || !last) {
    content = contentFor(picker);
    frozen.current = {
      rows: picker.rows,
      query: picker.query,
      selectedKeys: picker.selectedKeys,
      element: content,
    };
  } else if (sameKeys(last.selectedKeys, picker.selectedKeys)) {
    content = last.element;
  } else {
    content = contentFor({ ...picker, rows: last.rows, query: last.query });
    frozen.current = {
      ...last,
      selectedKeys: picker.selectedKeys,
      element: content,
    };
  }

  return (
    <View style={[base.container, styles.container]}>
      {label ? (
        <Text style={[base.label, styles.label]}>
          {label}
          {required ? (
            <Text style={[base.requiredMark, styles.requiredMark]}> *</Text>
          ) : null}
        </Text>
      ) : null}

      {renderTrigger ? (
        renderTrigger({
          picker,
          text,
          placeholder,
          error,
          disabled: picker.disabled,
          loading,
        })
      ) : (
        <Trigger
          picker={picker}
          text={text}
          placeholder={placeholder}
          label={label}
          hasError={hasError}
          loading={loading}
          chips={picker.isMultiple && props.multipleDisplay === 'chips'}
          rowLabel={rowLabel}
          base={base}
          styles={styles}
          strings={strings}
          tokens={tokens}
          icons={theme.icons}
          testID={testID}
        />
      )}

      {error ? <Text style={[base.error, styles.error]}>{error}</Text> : null}

      <Sheet
        visible={picker.isOpen}
        onRequestClose={picker.close}
        onDismissed={props.onDismiss}
        tokens={tokens}
        styles={styles}
        fixedHeight={picker.searchable && presentation === 'sheet'}
        bottomInset={props.bottomInset ?? insets.bottom}
        topInset={props.topInset ?? (insets.top || undefined)}
        presentation={presentation}
        modalProps={props.modalProps}
        closeOnBackdropPress={props.closeOnBackdropPress ?? true}
        swipeToClose={props.swipeToClose ?? true}
        testID={testID}
      >
        {content}
      </Sheet>
    </View>
  );
}

/**
 * A form field that opens a bottom sheet to pick one value (default) or
 * several (`multiple`). Controlled: pass `value` and `onChange`.
 */
type WithRef = { ref?: Ref<ActionSheetPickerHandle> };

interface ActionSheetPickerComponent {
  // One signature per mode so `V` is inferred from `value`.
  <T = KeyValueItem, V extends ValueType = ValueType>(
    props: SingleActionSheetPickerProps<T, V> & WithRef
  ): ReactElement;
  <T = KeyValueItem, V extends ValueType = ValueType>(
    props: MultiActionSheetPickerProps<T, V> & WithRef
  ): ReactElement;
  /** For wrappers that forward already-typed props of either mode. */
  <T = KeyValueItem, V extends ValueType = ValueType>(
    props: ActionSheetPickerProps<T, V> & WithRef
  ): ReactElement;
}

export const ActionSheetPicker = forwardRef(
  ActionSheetPickerInner
) as unknown as ActionSheetPickerComponent;

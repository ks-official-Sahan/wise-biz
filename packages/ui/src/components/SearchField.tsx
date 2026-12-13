import { IconSearch, IconX } from "@tabler/icons-react-native";
import { useCallback, useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Platform, StyleSheet, TextInput, View } from "react-native";

import { isFocusable } from "../a11y/web.ts";
import { createStyles } from "../theme/createStyles.ts";
import { focusRingStyle } from "../theme/focus.ts";
import { useTheme } from "../theme/ThemeProvider.tsx";

import { Icon } from "./Icon.tsx";
import { IconButton } from "./IconButton.tsx";
import { Text } from "./Text.tsx";

import type { TextInputProps } from "react-native";

export interface SearchFieldProps {
  /** Accessible name (not visible). */
  readonly label: string;
  readonly value: string;
  readonly onChangeText: (text: string) => void;
  /** Called after typing pauses for debounceMs, and at once on Enter or clear. */
  readonly onSearch: (query: string) => void;
  /** Default 150 ms. */
  readonly debounceMs?: number | undefined;
  readonly placeholder?: string;
  readonly testID?: string;
  /** Results for the current text, announced politely to screen readers. Undefined announces nothing. */
  readonly resultCount?: number | undefined;
}

const DEFAULT_DEBOUNCE_MS = 150;

const resultLabel = (n: number): string =>
  n === 0 ? "No results" : `${String(n)} result${n === 1 ? "" : "s"}`;

const useSearchStyles = createStyles((t) => ({
  root: {
    flexDirection: "row",
    alignItems: "center",
    gap: t.space[2],
    minHeight: Math.max(t.control.control, t.target.min),
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: t.radius.control,
    paddingLeft: t.space[4],
    paddingRight: t.space[1],
  },
  // Off screen but still read: a 1 px clipped box (opacity or display none would hide it from screen readers too).
  status: { position: "absolute", width: 1, height: 1, overflow: "hidden" },
  input: {
    flex: 1,
    fontFamily: t.fontFamily.body,
    fontSize: t.fontSize.md,
    minHeight: t.target.min,
  },
}));

/**
 * Search with a debounced onSearch. Enter (scanners end a scan with Enter) searches immediately and
 * cancels the pending debounce. Focus returns to the field after clear.
 */
export function SearchField({
  label,
  value,
  onChangeText,
  onSearch,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  placeholder,
  testID,
  resultCount,
}: SearchFieldProps) {
  const theme = useTheme();
  const styles = useSearchStyles();
  const inputNode = useRef<unknown>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const latest = useRef(value);
  const onSearchRef = useRef(onSearch);
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    onSearchRef.current = onSearch;
  }, [onSearch]);

  useEffect(() => {
    latest.current = value;
  }, [value]);

  const cancel = useCallback((): void => {
    if (timer.current !== undefined) clearTimeout(timer.current);
    timer.current = undefined;
  }, []);

  useEffect(() => cancel, [cancel]);

  const status = value.length === 0 || resultCount === undefined ? "" : resultLabel(resultCount);
  // VoiceOver on iOS ignores live regions; Android and the web read the region below.
  useEffect(() => {
    if (Platform.OS === "ios" && status !== "") AccessibilityInfo.announceForAccessibility(status);
  }, [status]);

  const handleChange = (text: string): void => {
    latest.current = text;
    onChangeText(text);
    cancel();
    timer.current = setTimeout(() => {
      timer.current = undefined;
      onSearchRef.current(text);
    }, debounceMs);
  };

  const submit = (): void => {
    cancel();
    onSearchRef.current(latest.current);
  };

  const clear = (): void => {
    cancel();
    latest.current = "";
    onChangeText("");
    onSearchRef.current("");
    if (isFocusable(inputNode.current)) inputNode.current.focus();
  };

  const inputProps: TextInputProps = {
    role: "searchbox",
    accessibilityLabel: label,
    placeholder,
    returnKeyType: "search",
    onSubmitEditing: submit,
    onFocus: () => {
      setFocused(true);
    },
    onBlur: () => {
      setFocused(false);
    },
  };

  return (
    <View
      style={[
        styles.root,
        {
          backgroundColor: theme.component.input.bg,
          borderColor: focused ? theme.component.input.borderFocus : theme.component.input.border,
        },
      ]}
    >
      <Icon icon={IconSearch} color={theme.component.input.placeholder} />
      <TextInput
        ref={(node: unknown) => {
          inputNode.current = node;
        }}
        {...inputProps}
        value={value}
        onChangeText={handleChange}
        placeholderTextColor={theme.component.input.placeholder}
        testID={testID}
        style={[
          styles.input,
          { color: theme.component.input.text },
          focusRingStyle(theme, focused),
        ]}
      />
      {value.length === 0 ? null : (
        <IconButton
          icon={IconX}
          accessibilityLabel="Clear search"
          onPress={clear}
          variant="ghost"
        />
      )}
      {/* Always mounted so each new count is announced (WCAG 4.1.3). */}
      <View aria-live="polite" style={styles.status} testID="search-results-status">
        {status === "" ? null : <Text variant="caption">{status}</Text>}
      </View>
    </View>
  );
}

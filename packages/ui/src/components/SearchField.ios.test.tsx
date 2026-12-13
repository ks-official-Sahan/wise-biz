import { describe, expect, it, vi } from "vitest";

import { renderWithTheme } from "../../test/render.tsx";

import { SearchField } from "./SearchField.tsx";

import type * as RNModule from "react-native";

// VoiceOver ignores aria-live, so on iOS the count is announced through AccessibilityInfo.
const announced = vi.hoisted(() => [] as string[]);

vi.mock("react-native", async (importOriginal) => {
  const actual = await importOriginal<typeof RNModule>();
  return {
    ...actual,
    Platform: { ...actual.Platform, OS: "ios" },
    AccessibilityInfo: {
      ...actual.AccessibilityInfo,
      announceForAccessibility: (message: string) => {
        announced.push(message);
      },
    },
  };
});

const field = (value: string, resultCount: number) => (
  <SearchField
    label="Search products"
    value={value}
    onChangeText={() => undefined}
    onSearch={() => undefined}
    resultCount={resultCount}
  />
);

describe("SearchField on iOS", () => {
  it("announces each new count once, and nothing for an empty query", () => {
    const { rerender } = renderWithTheme(field("", 8));
    expect(announced).toEqual([]);
    rerender(field("milk", 3));
    rerender(field("milk ", 3));
    rerender(field("milks", 0));
    expect(announced).toEqual(["3 results", "No results"]);
  });
});

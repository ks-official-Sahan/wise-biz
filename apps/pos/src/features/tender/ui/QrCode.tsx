import { View } from "react-native";

import { QUIET_ZONE, qrRuns } from "../model/qr.ts";

/**
 * A scannable QR code. Always black on white with a quiet zone, whatever the tenant theme: scanners need the contrast.
 */
export function QrCode(p: {
  readonly value: string;
  readonly size: number;
  readonly label: string;
}) {
  const { size, rows } = qrRuns(p.value);
  const m = Math.max(1, Math.floor(p.size / (size + QUIET_ZONE * 2)));
  return (
    <View
      accessible
      accessibilityRole="image"
      accessibilityLabel={p.label}
      style={{ backgroundColor: "#FFFFFF", padding: m * QUIET_ZONE }}
      testID="tender-qr-code"
    >
      {rows.map((runs, r) => (
        <View key={r} style={{ width: m * size, height: m }}>
          {runs.map(([start, len]) => (
            <View
              key={start}
              style={{
                position: "absolute",
                left: start * m,
                width: len * m,
                height: m,
                backgroundColor: "#000000",
              }}
            />
          ))}
        </View>
      ))}
    </View>
  );
}

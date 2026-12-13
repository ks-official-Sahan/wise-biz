const CODES: Readonly<Record<string, string>> = {
  LK: "94",
  IN: "91",
  US: "1",
  CA: "1",
  GB: "44",
  AU: "61",
  AE: "971",
  SG: "65",
  MY: "60",
  MV: "960",
  BD: "880",
  PK: "92",
  NP: "977",
  NZ: "64",
};

export const callingCodeFor = (country: string): string | null =>
  CODES[country.toUpperCase()] ?? null;

/** National significant number length [min, max] per calling code above (digits after the code, no trunk 0). */
const NSN: Readonly<Record<string, readonly [number, number]>> = {
  "94": [9, 9],
  "91": [10, 10],
  "1": [10, 10],
  "44": [9, 10],
  "61": [9, 9],
  "971": [8, 9],
  "65": [8, 8],
  "60": [8, 10],
  "960": [7, 7],
  "880": [10, 10],
  "92": [10, 10],
  "977": [8, 10],
  "64": [8, 10],
};

const fits = (len: number, range: readonly [number, number] | undefined) =>
  range !== undefined && len >= range[0] && len <= range[1];

/**
 * E.164-style form `+<digits>` (8-15 digits). `00` = international prefix, a single leading `0` = national trunk
 * prefix, otherwise the number is taken as national. Without a calling code only `+`/`00` numbers are valid.
 * The same number typed in common local styles must normalize to one value, or the lookup hash misses it:
 * "(0)" after a country code is dropped; "+<own code>0..." drops the trunk 0 (every country in CODES omits it
 * internationally); digits that start with the tenant's code and are too long to be national get a "+".
 * shortcut: no area-code rules, upgrade to libphonenumber if carrier validation is needed.
 */
export function normalizePhone(raw: string, defaultCallingCode: string | null): string | null {
  let s = raw.replace(/\(0\)/g, "").replace(/[\s\-.()]/g, "");
  if (s.startsWith("00")) s = `+${s.slice(2)}`;
  else if (!s.startsWith("+")) {
    if (defaultCallingCode === null) return null;
    const nsn = NSN[defaultCallingCode];
    const hasCode =
      s.startsWith(defaultCallingCode) &&
      !fits(s.length, nsn) &&
      fits(s.length - defaultCallingCode.length, nsn);
    s = hasCode ? `+${s}` : `+${defaultCallingCode}${s.startsWith("0") ? s.slice(1) : s}`;
  }
  if (defaultCallingCode !== null && s.startsWith(`+${defaultCallingCode}0`)) {
    // strip only when the 0 makes the number too long, so a second pass never strips again
    const nsn = NSN[defaultCallingCode];
    const rest = s.length - defaultCallingCode.length - 1;
    if (!fits(rest, nsn) && fits(rest - 1, nsn)) {
      s = `+${defaultCallingCode}${s.slice(defaultCallingCode.length + 2)}`;
    }
  }
  return /^\+[1-9][0-9]{7,14}$/.test(s) ? s : null;
}

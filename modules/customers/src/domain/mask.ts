/** The last 3 digits, and only when at least 4 stay hidden. */
export function maskPhone(phone: string): string {
  const shown = phone.length >= 7 ? 3 : 0;
  return "*".repeat(phone.length - shown) + phone.slice(phone.length - shown);
}

/** The domain and, for a local part of 3 or more, its first character. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  return `${at >= 3 ? email.slice(0, 1) : ""}***${email.slice(at)}`;
}

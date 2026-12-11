// @upstash/redis is an optional peer of @sahan-sac/analytics-kit and is not installed: the API hands the kit a
// node-redis adapter (analytics-redis.ts). Without this the kit's `Redis` type is an error type. It names only the
// entry point the kit calls; the adapter's real-Redis test proves the commands behind it.
declare module "@upstash/redis" {
  export interface Redis {
    pipeline(): unknown;
  }
}

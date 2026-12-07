// Types for security-headers.js, so Vitest and the type check can import it.
export declare const CSP: string;
export declare const DENIED_FEATURES: readonly string[];
export declare const PERMISSIONS_POLICY: string;
export declare const TRUSTED_TYPES_POLICY: string;
export declare const ERROR_CACHE_CONTROL: string;
export declare const SECURITY_HEADERS: Readonly<Record<string, string>>;
export declare const WORKER_FIRST_PATTERNS: readonly string[];
export declare const ASSET_CACHE_RULES: ReadonlyArray<{ pattern: string; value: string }>;
export declare function matchesPattern(pattern: string, pathname: string): boolean;
export declare function cacheControlFor(pathname: string): string | undefined;
export declare function applySecurity(headers: Headers): Headers;
export declare function headersFileText(): string;

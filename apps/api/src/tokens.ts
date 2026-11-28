export const API_CONFIG = Symbol('API_CONFIG');
export const PG_POOL = Symbol('PG_POOL');
export const AUTH_PROVIDER = Symbol('AUTH_PROVIDER');
/** The HTTP client for every call to Microsoft: sign-in, tokens and Graph. Tests replace it. */
export const ENTRA_FETCH = Symbol('ENTRA_FETCH');
export const MICROSOFT_GRAPH = Symbol('MICROSOFT_GRAPH');
/** The separate actions app's Graph client (D22, ADR-026). Null when it isn't configured. */
export const MICROSOFT_ACTIONS_GRAPH = Symbol('MICROSOFT_ACTIONS_GRAPH');

/// <reference types="astro/client" />

interface ImportMetaEnv {
  readonly FLAGSMITH_SERVER_KEY: string;
  readonly FLAGSMITH_ENV_KEY: string;
  readonly FLAGSMITH_FEATURE_ID?: string;
  readonly FLAGSMITH_DEMO_MODE?: string;
  readonly FLAGSMITH_FEATURE_NAME: string;
  readonly FLAGSMITH_EDGE_API_URL?: string;
  readonly FLAGSMITH_ADMIN_API_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

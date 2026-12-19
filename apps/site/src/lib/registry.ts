import { swe03Tool } from '@dataopskit/tool-swe-03';
import { swe01Tool } from '@dataopskit/tool-swe-01';
import { obs03Tool } from '@dataopskit/tool-obs-03';
import { orc04Tool } from '@dataopskit/tool-orc-04';
import { net02Tool } from '@dataopskit/tool-net-02';
import { dat02Tool } from '@dataopskit/tool-dat-02';
import { orc01Tool } from '@dataopskit/tool-orc-01';
import { sql04Tool } from '@dataopskit/tool-sql-04';
import { sql07Tool } from '@dataopskit/tool-sql-07';
import { cld03Tool } from '@dataopskit/tool-cld-03';
import { dat01Tool } from '@dataopskit/tool-dat-01';
import { dat03Tool } from '@dataopskit/tool-dat-03';
import { dat12Tool } from '@dataopskit/tool-dat-12';
import { snf01Tool } from '@dataopskit/tool-snf-01';
import { idn01Tool } from '@dataopskit/tool-idn-01';
import { net01Tool } from '@dataopskit/tool-net-01';
import { orc03Tool } from '@dataopskit/tool-orc-03';
import { orc02Tool } from '@dataopskit/tool-orc-02';
import { net03Tool } from '@dataopskit/tool-net-03';
import { sql12Tool } from '@dataopskit/tool-sql-12';
import { orc11Tool } from '@dataopskit/tool-orc-11';
import { dat07Tool } from '@dataopskit/tool-dat-07';
import { dbx07Tool } from '@dataopskit/tool-dbx-07';
import { sql13Tool } from '@dataopskit/tool-sql-13';
import { dat19Tool } from '@dataopskit/tool-dat-19';
import { dat23Tool } from '@dataopskit/tool-dat-23';
import { dat24Tool } from '@dataopskit/tool-dat-24';
import { dat18Tool } from '@dataopskit/tool-dat-18';
import { dat20Tool } from '@dataopskit/tool-dat-20';
import { dat21Tool } from '@dataopskit/tool-dat-21';
import { dat22Tool } from '@dataopskit/tool-dat-22';
import { swe04Tool } from '@dataopskit/tool-swe-04';
import { dat05Tool } from '@dataopskit/tool-dat-05';
import { dat04Tool } from '@dataopskit/tool-dat-04';
import { sql24Tool } from '@dataopskit/tool-sql-24';
import { orc14Tool } from '@dataopskit/tool-orc-14';
import { swe08Tool } from '@dataopskit/tool-swe-08';
import { swe07Tool } from '@dataopskit/tool-swe-07';

/**
 * Only working, tested tools appear in the public registry (D-006).
 * Planned ideas live in GitHub issues, never on the site.
 */
export const LIVE_TOOLS = [net01Tool, idn01Tool, orc03Tool, snf01Tool, dat03Tool, cld03Tool, dat01Tool, sql07Tool, sql04Tool, orc01Tool, dat02Tool, net02Tool, orc04Tool, obs03Tool, swe01Tool, dat12Tool, orc02Tool, net03Tool, sql12Tool, orc11Tool, dat07Tool, swe03Tool, dbx07Tool, sql13Tool, dat19Tool, dat23Tool, dat24Tool, dat18Tool, dat20Tool, dat21Tool, dat22Tool, swe04Tool, dat04Tool, dat05Tool, sql24Tool, orc14Tool, swe08Tool, swe07Tool] as const;

export const ROLE_LABELS = {
  D: 'Data engineer',
  A: 'Data analyst',
  P: 'Platform engineer',
  S: 'Software engineer',
} as const;

export const CATEGORY_LABELS = {
  sql: 'SQL & databases',
  data: 'Data & files',
  snowflake: 'Snowflake',
  databricks: 'Databricks & Spark',
  orchestration: 'Orchestration & time',
  cloud: 'Cloud & FinOps',
  networking: 'Networking',
  identity: 'Identity & security',
  streaming: 'Streaming',
  observability: 'Observability',
  software: 'Software & APIs',
  analytics: 'Analytics & BI',
} as const;

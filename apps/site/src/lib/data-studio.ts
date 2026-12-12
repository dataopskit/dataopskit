/**
 * Data Studio lite (issue #15): the panels every Data Studio page shares, in tab order.
 * Each tool page opens the same studio at its own panel, so a file dropped on any of them
 * can be previewed, profiled, turned into DDL, queried, turned into data-quality rules or converted without leaving the page.
 */
import type { StudioPanel } from '@dataopskit/tool-dat-03/studio';
import { previewPanel } from '@dataopskit/tool-dat-03/ui';
import { profilePanel } from '@dataopskit/tool-dat-01/ui';
import { ddlPanel } from '@dataopskit/tool-sql-07/ui';
import { sqlPanel } from '@dataopskit/tool-sql-04/ui';
import { rulesPanel } from '@dataopskit/tool-dat-12/ui';
import { convertPanel } from '@dataopskit/tool-dat-04/ui';

export const STUDIO_PANELS: readonly StudioPanel[] = [previewPanel, profilePanel, ddlPanel, sqlPanel, rulesPanel, convertPanel];

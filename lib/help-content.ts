import type { Language } from '@/lib/i18n';
import { HELP_EN } from '@/lib/help-en';
import { HELP_CS } from '@/lib/help-cs';

/** One piece of a help page. Text may contain **bold**. `img` points at /help/<lang>/<id>.webp and `legend` explains its numbered markers. */
export type Block =
  | { t: 'p'; x: string }
  | { t: 'h'; x: string }
  | { t: 'list'; x: string[] }
  | { t: 'steps'; x: string[] }
  | { t: 'img'; id: string; alt: string }
  | { t: 'legend'; x: string[] }
  | { t: 'tip'; x: string }
  | { t: 'ex'; x: string };

export interface HelpPage {
  id: string;
  /** sidebar group heading */
  group: string;
  /** nested under this page id in the sidebar (the "Common situations" cases) */
  parent?: string;
  title: string;
  lead: string;
  blocks: Block[];
}

export interface HelpDoc {
  ui: { title: string; open: string; menu: string; tip: string; example: string; next: string; prev: string; home: string };
  pages: HelpPage[];
}

export const HELP: Record<Language, HelpDoc> = { en: HELP_EN, cs: HELP_CS };

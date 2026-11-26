/**
 * Every Material Symbols icon the app may render. The shipped icon font is
 * subset to exactly these ligatures (scripts/subset-icons.py), so `Icon` only
 * accepts names from this list and the type checker catches a missing glyph.
 * After adding a name, run: python3 scripts/subset-icons.py
 */
export const ICONS = [
  "add", "add_comment", "arrow_back", "article", "attach_file", "chat", "cloud_off", "dark_mode", "deployed_code",
  "description", "dns", "dock_to_left", "edit", "error", "explore_off", "flag", "folder", "folder_managed",
  "folder_open", "format_textdirection_r_to_l", "forum", "help", "info", "light_mode", "link", "link_off",
  "local_shipping", "lock", "logout", "menu_book", "monitoring", "pending_actions", "play_arrow", "report",
  "search_off", "send", "sensors", "speaker_notes_off", "stacks", "sync", "terminal",
] as const;
export type IconName = (typeof ICONS)[number];

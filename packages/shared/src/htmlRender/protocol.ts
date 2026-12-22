export const HOST_CONTEXT_CHANGED_METHOD = "ui/notifications/host-context-changed";
export const OPEN_LINK_METHOD = "ui/open-link";
export const SIZE_CHANGED_METHOD = "ui/notifications/size-changed";
// Custom bridge forwards app shortcuts because focused frames otherwise capture them.
export const SHORTCUTS_METHOD = "kcode/notifications/shortcuts";
export const KEY_DOWN_METHOD = "kcode/notifications/keydown";
export const OPEN_IMAGE_METHOD = "kcode/notifications/open-image";

export const THEME_FRAGMENT_KEY = "kcode-theme";

export const CONTAIN_SCROLL_FRAGMENT_KEY = "kcode-contain-scroll";

export const FILE_PREVIEW_SCROLL_METHOD = "kcode/notifications/file-preview-scroll";
export const FILE_PREVIEW_RESTORE_SCROLL_METHOD = "kcode/file-preview/restore-scroll";
export const FILE_PREVIEW_SCROLL_RESTORED_METHOD =
  "kcode/notifications/file-preview-scroll-restored";

/** Browsers compile `pattern` with the `v` flag: escape `-` and `/`. */

export const usernameInputPattern = "[a-zA-Z0-9_.\\-]+";

export const dockerContainerNameInputPattern = "^[a-zA-Z0-9][a-zA-Z0-9_.\\-]{0,127}$";

export const runtimeJarFilenameInputPattern = "^(?!.*\\.\\.)[^\\\\\\/]*\\.jar$";

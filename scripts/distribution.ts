// 配布版・対応プラットフォームはここで管理する。CLI を必ず最後に扱う。
export const version: string = "0.1.2";
export const cli="@ttokutake/unused-check";
export const targets=["linux-x64-gnu","linux-x64-musl","linux-arm64-gnu","linux-arm64-musl",
  "darwin-arm64","win32-x64","win32-arm64"];
export const repository="git+https://github.com/ttokutake/unused-check.git";

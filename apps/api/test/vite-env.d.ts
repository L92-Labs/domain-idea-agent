// Ambient module declarations for vitest test files.
//
// Vite supports importing files as strings via the `?raw` suffix
// (https://vite.dev/guide/assets.html#importing-asset-as-string). The vitest
// pool workers uses vite for transform, so the import works at runtime, but
// TypeScript needs an ambient declaration to type-check it.
declare module "*?raw" {
  const content: string;
  export default content;
}

// Bun supports `import txt from "./file.sql" with { type: "text" }`.
// This shim teaches TypeScript the import type for compile-time checks.
declare module "*.sql" {
  const text: string;
  export default text;
}

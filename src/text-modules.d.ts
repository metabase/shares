// files bundled as text by the wrangler.toml [[rules]]
declare module '*/bin/share' {
  const text: string
  export default text
}
declare module '*.md' {
  const text: string
  export default text
}
declare module '*/cli/install.sh' {
  const text: string
  export default text
}
declare module '*/cli/install.ps1' {
  const text: string
  export default text
}
// browser scripts that the worker puts into its pages (src/client/)
declare module '*.js.txt' {
  const text: string
  export default text
}

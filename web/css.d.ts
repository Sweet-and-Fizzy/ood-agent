// The build loads the element's stylesheet as text, which the element adopts.
declare module '*.css' {
  const text: string;
  export default text;
}

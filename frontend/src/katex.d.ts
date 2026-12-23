declare module "katex" {
  export interface KatexOptions {
    displayMode?: boolean;
    output?: "html" | "mathml" | "htmlAndMathml";
    throwOnError?: boolean;
    errorColor?: string;
    strict?: boolean | "ignore" | "warn" | "error";
    trust?: boolean;
  }

  const katex: {
    render(expression: string, baseNode: HTMLElement, options?: KatexOptions): void;
    renderToString(expression: string, options?: KatexOptions): string;
  };

  export default katex;
}

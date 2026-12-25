# Math rendering in chat and artifacts

Chat messages and Markdown artifacts render TeX math with the bundled KaTeX
(`packages/ui/src/components/ai-elements/message.tsx`, `@streamdown/math` with single-dollar inline
math). Markdown artifacts use the same renderer (`specs/artifacts.md`, "Math in Markdown
artifacts"). Nothing is fetched: fonts and styles come from the bundled `katex` package. Rendering
is ordinary DOM and CSS; there is no separate GPU path.

import type { NamespaceSource } from "@domain-idea-agent/schemas";

/**
 * §8b — ecosystem -> namespace source set.
 *
 * Sources[] on the request always wins; otherwise we fall back to the ecosystem
 * mapping; otherwise to the default cross-language set.
 *
 *   python -> pypi + github + docker
 *   node   -> npm  + github + jsr
 *   rust   -> crates + github
 *   go     -> github + docker
 *   cli    -> homebrew + npm + github
 *   ai     -> huggingface + pypi + github
 *
 * The default set is the union of the most common registries a new brand would
 * want to defend across languages: github, npm, pypi, docker.
 */

export const DEFAULT_NAMESPACE_SOURCES: NamespaceSource[] = [
  "github",
  "npm",
  "pypi",
  "docker",
];

export const ECOSYSTEM_SOURCES: Readonly<Record<string, NamespaceSource[]>> = {
  python: ["pypi", "github", "docker"],
  node: ["npm", "github", "jsr"],
  rust: ["crates", "github"],
  go: ["github", "docker"],
  cli: ["homebrew", "npm", "github"],
  ai: ["huggingface", "pypi", "github"],
};

/**
 * Resolve which sources to query for a namespace lookup.
 * Precedence (spec §8b): explicit `sources[]` > ecosystem map > default set.
 * Returns a de-duplicated, ecosystem-order-preserved list.
 */
export function resolveSources(input: {
  ecosystem?: string | undefined;
  sources?: NamespaceSource[] | undefined;
}): NamespaceSource[] {
  if (input.sources && input.sources.length > 0) {
    return dedupe(input.sources);
  }
  if (input.ecosystem && ECOSYSTEM_SOURCES[input.ecosystem]) {
    return [...ECOSYSTEM_SOURCES[input.ecosystem]!];
  }
  return [...DEFAULT_NAMESPACE_SOURCES];
}

function dedupe<T>(arr: T[]): T[] {
  const seen = new Set<T>();
  const out: T[] = [];
  for (const a of arr) {
    if (!seen.has(a)) {
      seen.add(a);
      out.push(a);
    }
  }
  return out;
}

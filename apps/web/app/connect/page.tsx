"use client";

import { useState } from "react";
import Link from "next/link";
import { Check, Copy, KeyRound } from "lucide-react";
import { mintApiKey, mcpEndpointUrl, ApiError } from "@/lib/api";
import { readAccess } from "@/lib/access";
import { AccessDialog } from "../access-dialog";
import { SiteShell } from "../site-shell";

/**
 * P6 — /connect: distribution landing for agent builders. One page answers:
 * what can my agent do, how do I connect it, and how do I get a key.
 *
 * Key flow: verify email (AccessDialog) → mint a FREE `sk_live_…` key →
 * shown once, copy to clipboard. Client configs are copy-paste blocks per
 * client (Claude Code, Cursor, Claude Desktop via mcp-remote, raw curl).
 */
export default function ConnectPage() {
  const [accessOpen, setAccessOpen] = useState(false);
  const [key, setKey] = useState<string | null>(null);
  const [keyPrefix, setKeyPrefix] = useState<string | null>(null);
  const [minting, setMinting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const mcpUrl = mcpEndpointUrl();
  const verified = Boolean(readAccess());

  async function copy(text: string, id: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(id);
      window.setTimeout(() => setCopied(null), 1800);
    } catch {
      window.prompt("Copy this:", text);
    }
  }

  async function mint() {
    setMinting(true);
    setError(null);
    try {
      const result = await mintApiKey();
      setKey(result.apiKey);
      setKeyPrefix(result.keyPrefix);
    } catch (e) {
      if (e instanceof ApiError && e.code === "key_exists") {
        setError("This email already has a key. Rotation is manual — contact the operator.");
      } else {
        setError(e instanceof ApiError ? e.message : "Could not mint a key. Try again.");
      }
    } finally {
      setMinting(false);
    }
  }

  const bearer = key ? `Bearer ${key}` : "Bearer sk_live_YOUR_KEY";
  const claudeCodeCmd = `claude mcp add --transport http domainagent ${mcpUrl} --header "Authorization: ${bearer}"`;
  const cursorJson = JSON.stringify(
    {
      mcpServers: {
        domainagent: {
          type: "http",
          url: mcpUrl,
          headers: { Authorization: bearer },
        },
      },
    },
    null,
    2,
  );
  const desktopJson = JSON.stringify(
    {
      mcpServers: {
        domainagent: {
          command: "npx",
          args: ["-y", "mcp-remote", mcpUrl, "--header", `Authorization:${bearer}`],
        },
      },
    },
    null,
    2,
  );
  const curlSmoke = `curl -X POST ${mcpUrl} \\
  -H "Authorization: ${bearer}" \\
  -H "content-type: application/json" \\
  -H "accept: application/json, text/event-stream" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;

  return (
    <SiteShell>
      <section className="connect" aria-labelledby="connect-title">
        <header className="results-heading">
          <div>
            <p className="panel-kicker">For agent builders</p>
            <h1 id="connect-title">Give your agent domain superpowers</h1>
            <p>
              Naminx ships a remote MCP server: your agent can
              generate ranked name candidates, verify live domain availability,
              check github/npm handles, and watch taken domains for drops.
            </p>
          </div>
        </header>

        {/* Step 1 — key */}
        <div className="connect-step">
          <h2>
            <span className="connect-step-num tabular">1</span> Get your key
          </h2>
          {key ? (
            <div className="connect-key" role="status">
              <p>
                <KeyRound size={14} aria-hidden="true" /> Your key (shown once —
                copy it now). Prefix <code>{keyPrefix}</code>.
              </p>
              <div className="connect-key-row">
                <code className="connect-key-value tabular">{key}</code>
                <button
                  className="ra-button"
                  type="button"
                  onClick={() => copy(key, "key")}
                >
                  {copied === "key" ? <Check size={14} /> : <Copy size={14} />}
                  {copied === "key" ? "Copied" : "Copy key"}
                </button>
              </div>
            </div>
          ) : (
            <div className="connect-key">
              <p>
                {verified
                  ? "Email verified. Mint your free API key — it unlocks the MCP tools below at free-tier quotas."
                  : "Verify your email (no account, no password), then mint a free API key. It stays bound to this email; Pro upgrades are manual."}
              </p>
              {!key && (
                <div className="error-actions">
                  <button
                    className="submit"
                    type="button"
                    disabled={minting}
                    onClick={() => {
                      if (verified) void mint();
                      else setAccessOpen(true);
                    }}
                  >
                    <KeyRound size={16} aria-hidden="true" />
                    <span>
                      {minting
                        ? "Minting…"
                        : verified
                          ? "Mint my API key"
                          : "Verify email to continue"}
                    </span>
                  </button>
                </div>
              )}
              {error && (
                <p className="field-error" role="alert">
                  {error}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Step 2 — connect a client */}
        <div className="connect-step">
          <h2>
            <span className="connect-step-num tabular">2</span> Connect a client
          </h2>
          <p className="connect-endpoint">
            Endpoint: <code>{mcpUrl}</code> · Streamable HTTP · protocol{" "}
            <code>2025-06-18</code>
          </p>

          <ClientBlock
            id="claude-code"
            title="Claude Code"
            code={claudeCodeCmd}
            copied={copied}
            onCopy={copy}
          />
          <ClientBlock
            id="cursor"
            title="Cursor / any HTTP-capable client"
            code={cursorJson}
            copied={copied}
            onCopy={copy}
          />
          <ClientBlock
            id="desktop"
            title="Claude Desktop (mcp-remote bridge)"
            code={desktopJson}
            copied={copied}
            onCopy={copy}
          />
          <ClientBlock
            id="curl"
            title="Smoke test with curl"
            code={curlSmoke}
            copied={copied}
            onCopy={copy}
          />
        </div>

        {/* Step 3 — tools */}
        <div className="connect-step">
          <h2>
            <span className="connect-step-num tabular">3</span> What your agent
            gets
          </h2>
          <ul className="connect-tools">
            <li>
              <code>suggest_domains</code> — idea → ranked, verified shortlist
              (base score, per-TLD availability, crowding badges, verdicts).
            </li>
            <li>
              <code>check_availability</code> — live RDAP → Registrar → WHOIS
              check for 1–100 domains, cache-first.
            </li>
            <li>
              <code>check_namespace</code> — github/npm/pypi/docker and 8 more
              registries: is the handle free?
            </li>
            <li>
              <code>watch_domain</code> — watch a taken domain; the 6-hour cron
              emails when it drops. Drop-date aware.
            </li>
            <li>
              <code>generate_logo</code> — monochrome SVG logo concepts for a
              name: up to 3 per call free (shared daily budget), up to 6 with
              a Pro key.
            </li>
            <li>
              <code>derive_brand_kit</code> — a tailored palette, typography,
              voice and tagline; recolor + export a selected mark.
            </li>
          </ul>
          <p>
            Full HTTP API + schema reference:{" "}
            <Link href="https://github.com/L92-Labs/domain-idea-agent/tree/main/docs">
              docs
            </Link>
            . Prefer the browser? <Link href="/">Build a shortlist here</Link>{" "}
            first.
          </p>
        </div>

        <AccessDialog
          open={accessOpen}
          onClose={() => setAccessOpen(false)}
          onVerified={() => {
            // Re-render: the verified state now shows "Mint my API key".
            setAccessOpen(false);
          }}
        />
      </section>
    </SiteShell>
  );
}

function ClientBlock({
  id,
  title,
  code,
  copied,
  onCopy,
}: {
  id: string;
  title: string;
  code: string;
  copied: string | null;
  onCopy: (text: string, id: string) => void;
}) {
  return (
    <div className="connect-client">
      <div className="connect-client-head">
        <h3>{title}</h3>
        <button
          className="ra-button"
          type="button"
          onClick={() => onCopy(code, id)}
        >
          {copied === id ? <Check size={14} /> : <Copy size={14} />}
          {copied === id ? "Copied" : "Copy"}
        </button>
      </div>
      <pre className="connect-code tabular" aria-label={`${title} configuration`}>
        {code}
      </pre>
    </div>
  );
}

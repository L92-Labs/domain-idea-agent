import type { BrandKitResponse } from "@/lib/api";

/** Collapsible usage guidance (min size, clear space, prohibited uses). */
export function UsageBlock({ usage }: { usage: BrandKitResponse["usage"] }) {
  return (
    <details className="kit-usage">
      <summary>Usage guidance</summary>
      <div className="kit-usage-body">
        <dl className="kit-usage-rules">
          <div>
            <dt>Minimum size</dt>
            <dd className="tabular">{usage.minSize}px</dd>
          </div>
          <div>
            <dt>Clear space</dt>
            <dd>
              <span className="tabular">{usage.clearSpace}</span>× the mark
              height
            </dd>
          </div>
        </dl>
        <ul className="kit-usage-prohibited">
          {usage.prohibited.map((rule) => (
            <li key={rule}>{rule}</li>
          ))}
        </ul>
      </div>
    </details>
  );
}

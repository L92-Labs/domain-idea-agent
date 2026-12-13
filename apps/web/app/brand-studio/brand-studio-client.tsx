"use client";

import { useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { ArrowRight, FileArchive, Palette, Type, Wand2 } from "lucide-react";
import { BrandPanel } from "../brand-panel";
import styles from "../workspace.module.css";

const EXAMPLE_NAMES = [
  { name: "Lumen", idea: "A focus timer for deep work" },
  { name: "Northpath", idea: "A route planner for long-distance cycling" },
  { name: "Verra", idea: "A carbon-accounting platform for small businesses" },
  { name: "Cobalt", idea: "A CLI for shipping internal tools faster" },
];

const STEPS = [
  { title: "Build the foundation", body: "Get a clear audience, promise, positioning, and a rationale for the name — not a stack of generic adjectives." },
  { title: "Choose the expression", body: "Compare three colorways, refine the type, and explore logo concepts. Logo generation requires Pro access." },
  { title: "Leave ready to launch", body: "Use real homepage copy, preview the system in context, and export your guide, SVGs, and design tokens." },
];

export function BrandStudioClient() {
  const searchParams = useSearchParams();
  const initialName = searchParams.get("name") ?? "";
  const initialIdea = searchParams.get("idea") ?? "";
  const initialTld = (searchParams.get("tld") ?? "").trim().toLowerCase().replace(/^\./, "");

  const [name, setName] = useState(initialName);
  const [idea, setIdea] = useState(initialIdea);
  // Deep links retain the previous auto-start behavior and the selected ending.
  // Editing fields does not remount the panel; only explicit submission does.
  const [submitted, setSubmitted] = useState<{ name: string; idea: string; tld: string } | null>(
    initialName ? { name: initialName, idea: initialIdea, tld: initialTld } : null,
  );
  const isEmpty = !submitted;

  function applyAndSubmit(nextName: string, nextIdea: string) {
    const trimmed = nextName.trim();
    if (!trimmed) return;
    setName(trimmed);
    setIdea(nextIdea.trim());
    // A manually submitted name should not inherit a different name's TLD.
    setSubmitted({ name: trimmed, idea: nextIdea.trim(), tld: "" });
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    applyAndSubmit(name, idea);
  }

  return (
    <>
      <div className={styles.studio}>
        <div className={isEmpty ? styles.studioGrid : undefined}>
          <form className={`${styles.form}${isEmpty ? "" : ` ${styles.formCompact}`}`} onSubmit={onSubmit} noValidate aria-labelledby="brand-form-title">
            <h2 id="brand-form-title">{isEmpty ? "What’s your brand called?" : "Refine your brief"}</h2>
            <p className={styles.formIntro}>A name is the starting point. Your description helps shape the direction.</p>
            <div className="field-block">
              <label className="field-label" htmlFor="brand-name">Brand name <span aria-hidden="true">*</span></label>
              <input id="brand-name" className="brand-input" type="text" value={name}
                onChange={(event) => setName(event.target.value)} placeholder="e.g. Lumen"
                required aria-required="true" maxLength={64} />
            </div>
            <div className="field-block">
              <label className="field-label" htmlFor="brand-idea">Product description <span className="field-optional">(optional)</span></label>
              <textarea id="brand-idea" className={`brand-input ${styles.description}`} value={idea}
                onChange={(event) => setIdea(event.target.value)} rows={4}
                placeholder="A focus timer for thoughtful work. Calm, clear, and a little playful."
                maxLength={240} aria-describedby="brand-description-help" />
              <p id="brand-description-help" className={styles.note}>Tell us what you’re making, who it’s for, and how it should feel.</p>
            </div>
            <button className="submit" type="submit" disabled={!name.trim() || Boolean(
              submitted && submitted.name === name.trim() && submitted.idea === idea.trim(),
            )}>
              <span>{isEmpty ? "Build my brand direction" : "Update my direction"}</span><ArrowRight size={18} aria-hidden="true" />
            </button>
            <p className={styles.note}>Strategy, colors, type, and launch copy are included. Logo generation requires Pro access.</p>
            {isEmpty && (
              <div className={styles.examples}>
                <p>Or start generating with an example:</p>
                <div className={styles.exampleList} role="group" aria-label="Example brand briefs">
                  {EXAMPLE_NAMES.map((example) => (
                    <button className={styles.example} type="button" key={example.name}
                      onClick={() => applyAndSubmit(example.name, example.idea)}
                      aria-label={`Try ${example.name}: ${example.idea}`}>{example.name}</button>
                  ))}
                </div>
              </div>
            )}
          </form>
          {isEmpty && <StudioPreview />}
        </div>

        {submitted && (
          <BrandPanel key={`${submitted.name}::${submitted.idea}::${submitted.tld}`}
            name={submitted.name} idea={submitted.idea} tld={submitted.tld} />
        )}

        {isEmpty && (
          <section className={styles.guide} aria-labelledby="studio-guide-title">
            <h2 id="studio-guide-title">From a name to a point of view.</h2>
            <ol className={styles.steps}>
              {STEPS.map((step, index) => (
                <li key={step.title}><span className={styles.stepNumber} aria-hidden="true">0{index + 1}</span><h3>{step.title}</h3><p>{step.body}</p></li>
              ))}
            </ol>
            <div className={styles.deliverables} aria-label="Brand kit contents">
              <span><Wand2 size={15} aria-hidden="true" /> Logo directions</span>
              <span><Palette size={15} aria-hidden="true" /> 3 tailored colorways</span>
              <span><Type size={15} aria-hidden="true" /> Type, voice &amp; launch copy</span>
              <span><FileArchive size={15} aria-hidden="true" /> Brand guide &amp; exports</span>
            </div>
          </section>
        )}
      </div>
    </>
  );
}

// A static example communicates the output without making generation requests.
function StudioPreview() {
  return (
    <figure className={styles.preview} aria-label="Example brand direction for Lumen">
      <div className={styles.previewLabel}><span>A DIRECTION OF YOUR OWN</span><span>Example</span></div>
      <div className={styles.identity}>
        <span>THOUGHTFUL. CALM. FOCUSED.</span>
        <div className={styles.wordmark}>Lumen<span>.</span></div>
        <p>Make room for deep work.</p>
        <div className={styles.palette} aria-hidden="true"><span /><span /><span /><span /></div>
      </div>
      <div className={styles.typePreview}><strong>Aa</strong><span>Type with character.<br />A voice that feels like you.</span></div>
      <figcaption>Colors, typography, and voice that tell the same story. Your kit is tailored to your own name and description.</figcaption>
    </figure>
  );
}

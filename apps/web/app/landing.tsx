"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { ArrowRight, Check, Plus } from "lucide-react";
import styles from "./landing.module.css";

/* Design direction: editorial technology. Oversized Fraunces display type,
 * warm paper and terracotta tokens, an asymmetric naming-to-identity desk,
 * and generous section spacing. Geist keeps the product UI readable. One
 * staggered hero entrance uses opacity/transform; below-fold reveals use
 * transform only so content stays visible to readers and automated audits.
 * Content stays visible without JavaScript and respects reduced motion.
 * The product illustration is explicitly an example, never a live check.
 */

export function LandingHero() {
  return (
    <section className={styles.hero} aria-labelledby="hero-title">
      <div className={styles.heroCopy}>
        <p className={styles.eyebrow}><span /> A little clarity for your next big idea</p>
        <h1 id="hero-title">A name worth<br /><em>building on.</em></h1>
        <p className={styles.lede}>
          Find a memorable domain name for what you&apos;re making.
          Explore ideas, check availability, and turn your favorite into a brand.
        </p>
        <div className={styles.heroActions}>
          <Link className={styles.primary} href="/domain-search" prefetch={false}>
            Find your name <ArrowRight size={19} aria-hidden="true" />
          </Link>
          <Link className={styles.secondary} href="/brand-studio" prefetch={false}>Build your brand <ArrowRight size={17} aria-hidden="true" /></Link>
        </div>
        <p className={styles.heroNote}><Check size={14} aria-hidden="true" /> Start with an idea. No account needed to explore.</p>
      </div>

      <figure className={styles.preview} aria-label="Illustrative preview of a product idea becoming a domain shortlist and brand direction">
        <div className={styles.previewTop}><span className={styles.previewDots}><i /><i /><i /></span><span>Your idea, taking shape</span><span className={styles.exampleLabel}>Example</span></div>
        <div className={styles.brief}>
          <span className={styles.stepLabel}>01 / THE IDEA</span>
          <p>A calmer way to find your focus.</p>
          <span>A focus timer for people doing thoughtful work.</span>
        </div>
        <div className={styles.previewBody}>
          <div className={styles.nameList}>
            <span className={styles.stepLabel}>02 / THE SHORTLIST</span>
            <div className={styles.nameRow}><span>Lumen<span className={styles.ending}>.dev</span></span><span className={styles.selected}><Check size={13} aria-hidden="true" /> Favorite</span></div>
            <div className={styles.nameRow}><span>Tempo<span className={styles.ending}>.app</span></span><span className={styles.nameDot} /></div>
            <div className={styles.nameRow}><span>Stillio<span className={styles.ending}>.co</span></span><span className={styles.nameDot} /></div>
            <div className={styles.previewSignals}><span>Domain checks</span><span>Namespace signals</span></div>
          </div>
          <div className={styles.identity}>
            <span className={styles.stepLabel}>03 / THE DIRECTION</span>
            <div className={styles.identityWord}>Lumen<span>.</span></div>
            <p>Make room for deep work.</p>
            <div className={styles.swatches} aria-hidden="true"><span /><span /><span /><span /></div>
            <div className={styles.identityBottom}><span>Aa <small>Type &amp; tone</small></span><ArrowRight size={19} aria-hidden="true" /></div>
          </div>
        </div>
        <figcaption>One idea. A clearer direction.</figcaption>
      </figure>
      <div className={styles.trustStrip}>
        <p>Creative possibilities.<br /><strong>Practical checks.</strong></p>
        <div><span>Live domain availability</span><span>GitHub &amp; package namespaces</span><span>Tailored brand directions</span></div>
      </div>
    </section>
  );
}

const questions = [
  { question: "How do I get better name ideas?", answer: "Describe what you’re building, who it’s for, and the feeling you want the name to convey. Choose the domain endings you care about. You can then ask for shorter names or more ideas like a favorite." },
  { question: "Are the domain names actually available?", answer: "Results use domain registry and registrar checks, with cached results where available. Each ending shows its status and source. Availability can change, so confirm with your registrar before registering. An unknown status means the check was inconclusive." },
  { question: "What’s the difference between the two search modes?", answer: "Explore helps you browse naming possibilities with domain and namespace signals. Professional-ready adds a bounded review of the wider web footprint to screen candidates more closely. Neither mode provides trademark clearance." },
  { question: "What are namespace and crowding signals?", answer: "They indicate whether a name appears in places such as GitHub, npm, PyPI, and Docker, along with other collision signals. They help you spot a crowded name early. Missing or inconclusive evidence stays unknown." },
  { question: "Can I turn a name into a brand?", answer: "Yes. Send a favorite to the Brand studio to explore a visual direction, including a palette, typography, and voice. Logo generation requires Pro access; the studio explains when access is required." },
  { question: "Can I register a domain here?", answer: "Copy the domain you like and register it through your own registrar. Naminx helps you explore and compare names. It does not reserve domains or complete purchases, and its advisory checks are not a legal or trademark opinion." },
];

export function LandingStory() {
  const storyRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches || !window.IntersectionObserver) return;
    const elements = storyRef.current?.querySelectorAll<HTMLElement>("[data-reveal]") ?? [];
    const observer = new IntersectionObserver((entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.removeAttribute("data-reveal-pending");
          observer.unobserve(entry.target);
        }
      });
    }, { threshold: 0.08 });
    elements.forEach((element) => {
      if (element.getBoundingClientRect().top > window.innerHeight) element.setAttribute("data-reveal-pending", "");
      observer.observe(element);
    });
    return () => observer.disconnect();
  }, []);

  return (
    <div className={styles.story} ref={storyRef}>
      <section className={styles.features} aria-labelledby="features-title" data-reveal>
        <div className={styles.featuresHeading}>
          <p className={styles.eyebrow}>TWO TOOLS. ONE GOOD START.</p>
          <h2 id="features-title">Start with an idea.<br />Or <em>start with a name.</em></h2>
          <p>Find the name you need, or give the name you already love an identity of its own.</p>
        </div>
        <div className={styles.featureGrid}>
          <article className={styles.featureCard}>
            <span className={styles.featureNumber}>01 / DISCOVER</span>
            <h3>Domain Search</h3>
            <p>Describe your product. Explore brandable names with domain availability, namespace signals, and a shortlist of favorites.</p>
            <div className={styles.featureSample}><span>Your idea</span><ArrowRight size={16} aria-hidden="true" /><span>Your shortlist</span></div>
            <Link href="/domain-search" prefetch={false} className={styles.featureLink}>Find your name <ArrowRight size={18} aria-hidden="true" /></Link>
          </article>
          <article className={styles.featureCard}>
            <span className={styles.featureNumber}>02 / CREATE</span>
            <h3>Brand Studio</h3>
            <p>Bring a name and a product description. Explore logo directions, colors, typography, and voice that make it feel like you.</p>
            <div className={styles.featureSample}><span>Name + description</span><ArrowRight size={16} aria-hidden="true" /><span>Your identity</span></div>
            <Link href="/brand-studio" prefetch={false} className={styles.featureLink}>Build your brand <ArrowRight size={18} aria-hidden="true" /></Link>
          </article>
        </div>
      </section>

      <section className={styles.benefits} id="how-it-works" aria-labelledby="benefits-title" data-reveal>
        <div className={styles.sectionIntro}>
          <p className={styles.eyebrow}>LESS GUESSWORK. MORE MOMENTUM.</p>
          <h2 id="benefits-title">From “what if”<br />to <em>“that’s the one.”</em></h2>
          <p>The right name is more than a good word. It needs room to grow. Bring the creative and practical decisions together.</p>
          <Link className={styles.textLink} href="/domain-search" prefetch={false}>Put your idea to work <ArrowRight size={16} aria-hidden="true" /></Link>
        </div>
        <ol className={styles.benefitList}>
          <li><span className={styles.benefitNumber} aria-hidden="true">01</span><div><h3>Find possibilities you hadn’t thought of.</h3><p>Turn a rough brief into ranked, brandable names. Shape the tone, choose your endings, and keep exploring.</p><span className={styles.benefitTag}>Idea → possibilities</span></div></li>
          <li><span className={styles.benefitNumber} aria-hidden="true">02</span><div><h3>See the signals behind the name.</h3><p>Compare domain availability, developer namespaces, and signs of prior use. Save your favorites to a shortlist.</p><span className={styles.benefitTag}>Possibilities → confidence</span></div></li>
          <li><span className={styles.benefitNumber} aria-hidden="true">03</span><div><h3>Give your favorite a point of view.</h3><p>Take a favorite or a name you already have into Brand Studio. Explore colors, type, and voice that fit what you’re building.</p><Link className={styles.benefitTag} href="/brand-studio" prefetch={false}>Name → identity <ArrowRight size={13} aria-hidden="true" /></Link></div></li>
        </ol>
      </section>

      <section className={styles.faq} id="faq" aria-labelledby="faq-title" data-reveal>
        <div className={styles.sectionIntro}><p className={styles.eyebrow}>A FEW THINGS TO KNOW</p><h2 id="faq-title">Good questions.<br /><em>Clear answers.</em></h2><p>A little context before you commit to a name.</p></div>
        <div className={styles.questions}>{questions.map(({ question, answer }) => (
          <details className={styles.question} key={question}>
            <summary>{question}<Plus size={18} aria-hidden="true" /></summary>
            <p>{answer}</p>
          </details>
        ))}</div>
      </section>

      <section className={styles.finalCta} aria-labelledby="final-cta-title" data-reveal>
        <div><p className={styles.eyebrow}>EVERY GREAT THING STARTS SOMEWHERE.</p><h2 id="final-cta-title">Yours starts<br />with <em>a name.</em></h2><p>You bring the idea. Let&apos;s find what to call it.</p></div>
        <div className={styles.finalActions}><Link href="/domain-search" prefetch={false} className={styles.primary}>Find your name <ArrowRight size={20} aria-hidden="true" /></Link><Link href="/brand-studio" prefetch={false} className={styles.finalBrandLink}>Already have a name? Build your brand <ArrowRight size={14} aria-hidden="true" /></Link><span>No account needed to explore names.</span></div>
      </section>
    </div>
  );
}

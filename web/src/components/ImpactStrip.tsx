import { IMPACT_MODEL_TAG, impactCopy, type ColdChainImpact } from '../lib/impact';

/** The compact impact summary shared by the dispatch card and the printed work order. */
export function ImpactStrip({ impact }: { impact: ColdChainImpact }) {
  const copy = impactCopy(impact);
  return (
    <section className={`impact impact-${impact.outcome}`} aria-label="Cold-chain and SLA impact">
      <div className="impact-head">
        <span className="impact-title">Cold-chain &amp; SLA impact</span>
        <span className="impact-tag">{IMPACT_MODEL_TAG}</span>
      </div>
      <div className="impact-body">
        <div className="impact-figure">
          <span className="impact-num">{copy.figure}</span>
          <span className="impact-caption">{copy.caption}</span>
        </div>
        <div className="impact-lines">
          {copy.lines.map((line) => (
            <span key={line}>{line}</span>
          ))}
        </div>
      </div>
    </section>
  );
}

import { ArrowRight, Clock3, ShieldAlert, ShieldCheck, Thermometer, Wrench } from 'lucide-react';
import { formatReading } from '../format';
import { IMPACT_MODEL_TAG, impactCopy, type ColdChainImpact } from '../lib/impact';
import { REEFER_LIMIT_F } from '../lib/workflow';

/** The compact impact summary shared by the dispatch card and the printed work order. */
export function ImpactStrip({ impact, compact = false }: { impact: ColdChainImpact; compact?: boolean }) {
  const copy = impactCopy(impact);
  const temp = impact.tempToF;
  const warm = impact.overLimit && temp !== null;
  const RiskIcon = impact.outcome === 'at-risk' ? ShieldAlert : ShieldCheck;
  return (
    <section className={`impact impact-${impact.outcome}${compact ? ' impact-compact' : ''}`} aria-label="Cold-chain and SLA impact">
      <div className="impact-head">
        <span className="impact-title">Cold-chain &amp; SLA impact</span>
        <span className="impact-tag">{IMPACT_MODEL_TAG}</span>
      </div>
      <div className="impact-body">
        <div className="impact-figure">
          <span className="impact-num">{copy.figure}</span>
          <span className="impact-caption">{copy.caption}</span>
        </div>
        {compact ? (
          <ul className="impact-gates">
            {warm ? (
              <>
                <li title={copy.lines[0]}><Wrench size={12} aria-hidden="true" />{impact.certified ? 'Reefer certified' : 'Reefer certification missing'}</li>
                <li title={copy.lines[1]}><Thermometer size={12} aria-hidden="true" />{formatReading(temp)} / {REEFER_LIMIT_F}°F limit</li>
                <li title={copy.lines[2]}>
                  <RiskIcon size={12} aria-hidden="true" />
                  {impact.outcome === 'at-risk' ? 'Load at risk' : impact.pending ? 'Protection pending acceptance' : 'Load protected'}
                </li>
              </>
            ) : (
              <>
                <li title={copy.lines[0]}>
                  <Clock3 size={12} aria-hidden="true" />
                  <span className="mono">{impact.etaFromMin}</span>
                  <ArrowRight size={11} aria-label="to" />
                  <span className="mono">{impact.etaToMin} min ETA</span>
                </li>
                <li title={copy.lines[1]}>
                  <RiskIcon size={12} aria-hidden="true" />
                  {impact.marginMin < 0 ? 'Past SLA' : impact.pending ? 'Within SLA if accepted' : 'Within SLA'}
                </li>
              </>
            )}
          </ul>
        ) : (
          <div className="impact-lines">
            {copy.lines.map((line) => <span key={line}>{line}</span>)}
          </div>
        )}
      </div>
    </section>
  );
}

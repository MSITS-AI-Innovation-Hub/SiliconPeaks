'use client';

export type RunningModel = {id: string; name: string; method?: string};

// Same geometry as the home page convergence: lanes meet at x=390, one trace leaves to the right.
const W = 640, H = 240;
const NODE = {x: 390, y: H / 2};
// An open circle large enough to hold the elapsed-time counter.
const NODE_R = 36;
// Solid, dashed and dotted lanes in turn, as on the home page, so lanes stay apart without colour.
const LANE_STYLES = ['trace-lane-synthetic', 'trace-lane-face', 'trace-lane-audio'] as const;

function laneY(index: number, count: number) {
  return count === 1 ? NODE.y : 46 + index * ((H - 92) / (count - 1));
}

function lanePath(y: number) {
  const end = NODE.x - NODE_R;
  return y === NODE.y ? `M0 ${y}H${end}` : `M0 ${y}H250C320 ${y} ${end - 30} ${NODE.y} ${end} ${NODE.y}`;
}

/**
 * The DeepTrace signature drawn while a file is analyzed, as on the home page: one lane per running model
 * meeting at an open node, then a single trace to human review. Results stay separate; the node is where a
 * person reviews them, not a combined score. A moving pulse indicates that screening is in progress.
 */
export function ModelConvergence({models, elapsed}: {models: RunningModel[]; elapsed?: number}) {
  const count = models.length;
  return <div className="model-trace">
    {/* Names sit in their own column, each centred on the start of its lane, so they never cross the lines. */}
    <ul className={`model-trace-labels${count === 1 ? ' single' : ''}`} role="list" aria-label="Configured models"
      style={{'--lane-span': count === 1 ? 0 : (laneY(count - 1, count) - laneY(0, count)) / H} as React.CSSProperties}>
      {models.map(model => <li key={model.id} title={model.method}><span>{model.name}</span></li>)}
    </ul>
    <div className="model-trace-drawing">
    <svg viewBox={`0 0 ${W} ${H}`} aria-hidden="true">
      {models.map((model, index) => <g key={model.id} className={`trace-lane running ${LANE_STYLES[index % LANE_STYLES.length]}`}>
        <path className="trace-lane-path" d={lanePath(laneY(index, count))}/>
        <path className="model-trace-pulse" d={lanePath(laneY(index, count))} pathLength={100} style={{animationDelay: `${index * 140}ms`}}/>
      </g>)}
      <path className="trace-out" d={`M${NODE.x + NODE_R} ${NODE.y}H${W}`}/>
      <circle className="trace-node" cx={NODE.x} cy={NODE.y} r={NODE_R}/>
    </svg>
    {elapsed !== undefined && <span className="model-trace-elapsed running-elapsed" style={{left: `${NODE.x / W * 100}%`}}>{elapsed}s</span>}
    <p className="model-trace-review" style={{left: `${(NODE.x + NODE_R + 12) / W * 100}%`}}>
      Human review<small>{count} separate {count === 1 ? 'result' : 'results'}</small>
    </p>
    </div>
  </div>;
}

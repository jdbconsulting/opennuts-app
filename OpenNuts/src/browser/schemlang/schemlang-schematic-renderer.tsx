/**
 * Vector-art schematic renderer for the SchemLang viewer.
 *
 * Each ``define <Circuit>`` block from the source becomes a labeled
 * rectangle. Lanes are drawn as named pin stubs on either side of the
 * box -- input lanes (signals the role *receives*) on the left, output
 * lanes (signals the role *drives*) on the right, and bidirectional /
 * unknown lanes split between the two sides. Inheritance edges between
 * blocks (``define <Foo> : <Bar>``) are drawn as dashed arrows pointing
 * from the descendant to the base, when both blocks are visible.
 *
 * The whole render is one self-contained <svg>; no canvas, no WebGL,
 * no third-party dependencies. The viewer widget hosts this component
 * inside a scrollable, zoomable host.
 */

import * as React from '@theia/core/shared/react';

import { SchematicBlock, SchematicLane, SchematicModel } from '../../common/schemlang-protocol';

// ---------------------------------------------------------------
// Layout constants -- tweak in one place to restyle the schematic.
// ---------------------------------------------------------------
const MARGIN = 32;
const BLOCK_MIN_W = 220;
const BLOCK_W_PER_CHAR = 9;
const BLOCK_HEADER_H = 38;
const LANE_ROW_H = 22;
const LANE_FOOTER_H = 12;
const HORIZONTAL_GAP = 96;
const VERTICAL_GAP = 32;
const STUB_LEN = 14;
const PIN_LABEL_GAP = 6;
const PIN_RADIUS = 3.5;

interface BlockPlacement {
    block: SchematicBlock;
    x:     number;
    y:     number;
    w:     number;
    h:     number;
    /** Lane partition: those drawn on the left vs the right of the box. */
    leftLanes:  SchematicLane[];
    rightLanes: SchematicLane[];
    /** Y offsets of every lane, relative to the block top. Indexed by lane name. */
    laneY: Map<string, number>;
}

export interface SchematicRendererProps {
    model:    SchematicModel;
    /** When the user clicks a block name, this fires with its source line. */
    onJumpTo?: (line: number) => void;
    /** Optional zoom multiplier applied to the whole SVG. */
    zoom?:    number;
}

export const SchematicRenderer: React.FC<SchematicRendererProps> = props => {
    const zoom = props.zoom ?? 1;
    const placements = layoutBlocks(props.model);
    const bounds = computeBounds(placements);

    const width  = Math.max(320, bounds.w);
    const height = Math.max(240, bounds.h);

    return (
        <svg
            className="schemlang-schematic-svg"
            width={width * zoom}
            height={height * zoom}
            viewBox={`0 0 ${width} ${height}`}
            xmlns="http://www.w3.org/2000/svg"
            preserveAspectRatio="xMinYMin meet"
        >
            <defs>
                <marker id="schemlang-arrow" viewBox="0 0 10 10" refX="9" refY="5"
                        markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M 0 0 L 10 5 L 0 10 z" className="schemlang-arrow-head" />
                </marker>
                <pattern id="schemlang-grid" width="20" height="20" patternUnits="userSpaceOnUse">
                    <path d="M 20 0 L 0 0 0 20" className="schemlang-grid" />
                </pattern>
            </defs>

            <rect className="schemlang-bg" x={0} y={0} width={width} height={height} />
            <rect x={0} y={0} width={width} height={height} fill="url(#schemlang-grid)" />

            {renderInheritanceEdges(placements)}
            {placements.map(p => renderBlock(p, props.onJumpTo))}

            {placements.length === 0 && (
                <text className="schemlang-empty" x={width / 2} y={height / 2}
                      textAnchor="middle" dominantBaseline="central">
                    No `define &lt;Circuit&gt;` blocks found in this file.
                </text>
            )}
        </svg>
    );
};

// =====================================================================
// Layout.
// =====================================================================
function layoutBlocks(model: SchematicModel): BlockPlacement[] {
    const placements: BlockPlacement[] = [];
    let cursorY = MARGIN;
    for (const block of model.blocks) {
        const placement = layoutOneBlock(block, MARGIN, cursorY);
        placements.push(placement);
        cursorY = placement.y + placement.h + VERTICAL_GAP;
    }

    // Promote bases above derived circuits when both are visible: visit
    // the placement order, and if a block declares a base that's also
    // placed, ensure the base is to the left of the descendant by
    // shifting the descendant.
    const byName = new Map<string, BlockPlacement>();
    for (const p of placements) byName.set(p.block.name, p);
    for (const p of placements) {
        if (!p.block.base) continue;
        const basePlacement = byName.get(p.block.base);
        if (!basePlacement) continue;
        const minLeft = basePlacement.x + basePlacement.w + HORIZONTAL_GAP;
        if (p.x < minLeft) {
            const shift = minLeft - p.x;
            p.x += shift;
            // Also shift everything below this block on the same row to
            // avoid overlaps. Simplification: just shift this single
            // block; the linear vertical layout keeps siblings on
            // separate rows so collisions between them are impossible.
        }
    }

    return placements;
}

function layoutOneBlock(block: SchematicBlock, x: number, y: number): BlockPlacement {
    const { left, right } = partitionLanes(block);
    const titleLen = block.name.length + (block.base ? block.base.length + 4 : 0);
    const widestLane = Math.max(
        ...[...left, ...right].map(l => Math.max(l.name.length, (l.laneType ?? '').length)),
        8,
    );
    const w = Math.max(BLOCK_MIN_W, BLOCK_W_PER_CHAR * Math.max(titleLen, widestLane * 2 + 6));
    const rows = Math.max(left.length, right.length, 1);
    const h = BLOCK_HEADER_H + rows * LANE_ROW_H + LANE_FOOTER_H;

    const laneY = new Map<string, number>();
    for (let i = 0; i < left.length; ++i) {
        laneY.set(`L:${left[i].name}`, BLOCK_HEADER_H + i * LANE_ROW_H + LANE_ROW_H / 2);
    }
    for (let i = 0; i < right.length; ++i) {
        laneY.set(`R:${right[i].name}`, BLOCK_HEADER_H + i * LANE_ROW_H + LANE_ROW_H / 2);
    }
    return { block, x, y, w, h, leftLanes: left, rightLanes: right, laneY };
}

function partitionLanes(block: SchematicBlock): { left: SchematicLane[]; right: SchematicLane[] } {
    const left: SchematicLane[] = [];
    const right: SchematicLane[] = [];
    let leftCursor = 0;
    let rightCursor = 0;
    for (const lane of block.lanes) {
        const dir = lane.dir;
        if (dir === 'in') left.push(lane);
        else if (dir === 'out') right.push(lane);
        else if (dir === 'inout') {
            // Place inout lanes alternately left/right so that wide
            // bidirectional buses don't pile on one side.
            if (left.length <= right.length) left.push(lane);
            else right.push(lane);
        } else {
            // Unknown direction (we never resolved drives/receives for
            // this lane): split round-robin so the box looks balanced.
            if (leftCursor <= rightCursor) { left.push(lane); ++leftCursor; }
            else                            { right.push(lane); ++rightCursor; }
        }
    }
    return { left, right };
}

function computeBounds(placements: BlockPlacement[]): { w: number; h: number } {
    let maxRight = 0;
    let maxBottom = 0;
    for (const p of placements) {
        maxRight  = Math.max(maxRight,  p.x + p.w);
        maxBottom = Math.max(maxBottom, p.y + p.h);
    }
    return { w: maxRight + MARGIN, h: maxBottom + MARGIN };
}

// =====================================================================
// Rendering.
// =====================================================================
function renderBlock(p: BlockPlacement, onJumpTo?: (line: number) => void): React.ReactNode {
    const { block, x, y, w, h } = p;
    const titleY = y + 22;
    const subTitleY = titleY + 14;
    return (
        <g key={`block:${block.name}:${block.line}`} className="schemlang-block">
            <rect className="schemlang-block-rect"
                  x={x} y={y} width={w} height={h} rx={6} ry={6} />
            <line className="schemlang-block-divider"
                  x1={x} y1={y + BLOCK_HEADER_H} x2={x + w} y2={y + BLOCK_HEADER_H} />
            <text
                className="schemlang-block-title"
                x={x + w / 2} y={titleY}
                textAnchor="middle"
                onClick={onJumpTo ? () => onJumpTo(block.line) : undefined}>
                {block.name}
            </text>
            {block.base && (
                <text className="schemlang-block-base"
                      x={x + w / 2} y={subTitleY}
                      textAnchor="middle">
                    : &lt;{block.base}&gt;
                </text>
            )}
            {p.leftLanes.map(lane => renderLeftLane(p, lane))}
            {p.rightLanes.map(lane => renderRightLane(p, lane))}
            {p.block.roles.length > 0 && (
                <text className="schemlang-block-roles"
                      x={x + w / 2} y={y + h - 4}
                      textAnchor="middle">
                    roles: {p.block.roles.join(', ')}
                </text>
            )}
        </g>
    );
}

function renderLeftLane(p: BlockPlacement, lane: SchematicLane): React.ReactNode {
    const localY = p.laneY.get(`L:${lane.name}`)!;
    const yAbs = p.y + localY;
    const stubX1 = p.x - STUB_LEN;
    const stubX2 = p.x;
    return (
        <g key={`lane:L:${lane.name}`} className={`schemlang-lane schemlang-lane-${lane.dir}`}>
            <line className="schemlang-stub"
                  x1={stubX1} y1={yAbs} x2={stubX2} y2={yAbs} />
            <circle className="schemlang-pin"
                    cx={stubX1} cy={yAbs} r={PIN_RADIUS} />
            <text className="schemlang-lane-name"
                  x={p.x + PIN_LABEL_GAP} y={yAbs + 4}>
                {lane.name}
                {lane.laneType ? <tspan className="schemlang-lane-type"> : {lane.laneType}</tspan> : null}
            </text>
        </g>
    );
}

function renderRightLane(p: BlockPlacement, lane: SchematicLane): React.ReactNode {
    const localY = p.laneY.get(`R:${lane.name}`)!;
    const yAbs = p.y + localY;
    const stubX1 = p.x + p.w;
    const stubX2 = p.x + p.w + STUB_LEN;
    return (
        <g key={`lane:R:${lane.name}`} className={`schemlang-lane schemlang-lane-${lane.dir}`}>
            <line className="schemlang-stub"
                  x1={stubX1} y1={yAbs} x2={stubX2} y2={yAbs} />
            <circle className="schemlang-pin"
                    cx={stubX2} cy={yAbs} r={PIN_RADIUS} />
            <text className="schemlang-lane-name schemlang-lane-name-right"
                  x={p.x + p.w - PIN_LABEL_GAP} y={yAbs + 4}
                  textAnchor="end">
                {lane.name}
                {lane.laneType ? <tspan className="schemlang-lane-type"> : {lane.laneType}</tspan> : null}
            </text>
        </g>
    );
}

function renderInheritanceEdges(placements: BlockPlacement[]): React.ReactNode {
    const byName = new Map<string, BlockPlacement>();
    for (const p of placements) byName.set(p.block.name, p);
    const edges: React.ReactNode[] = [];
    for (const p of placements) {
        const baseName = p.block.base;
        if (!baseName) continue;
        const base = byName.get(baseName);
        if (!base) continue;
        // Edge from descendant's left edge midpoint to base's right
        // edge midpoint. Drawn behind the block strokes by being placed
        // first in the SVG; React preserves order.
        const x1 = p.x;
        const y1 = p.y + p.h / 2;
        const x2 = base.x + base.w;
        const y2 = base.y + base.h / 2;
        const midX = (x1 + x2) / 2;
        const d = `M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`;
        edges.push(
            <path
                key={`edge:${p.block.name}->${baseName}`}
                className="schemlang-inherit-edge"
                d={d}
                markerEnd="url(#schemlang-arrow)"
            />,
        );
    }
    return <g className="schemlang-inherit-edges">{edges}</g>;
}

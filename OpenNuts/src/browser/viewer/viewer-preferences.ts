/**
 * Theia preference contribution for the 3D viewer's mouse + modifier
 * controls. Exposes two settings:
 *
 *   - ``opennuts.viewer.controls.preset`` (string enum):
 *     name of a built-in preset. ``custom`` ignores the built-ins and
 *     uses ``bindings`` alone.
 *
 *   - ``opennuts.viewer.controls.bindings`` (string -> action map):
 *     per-binding overrides that take precedence over the preset.
 *     Keys are ``[alt+][ctrl+][shift+](lmb|mmb|rmb|wheel)``, values
 *     are ``orbit | pan | zoom | none``.
 *
 * Resolution is done at use-time by ``resolveBindings`` in
 * ``viewer-controls.ts``; see ``opennuts-viewer-widget.tsx`` for the
 * dispatch site.
 */

import { PreferenceContribution, PreferenceSchema } from '@theia/core';
import { PreferenceService } from '@theia/core/lib/common';
import { interfaces } from '@theia/core/shared/inversify';

import { DEFAULT_PRESET, ViewerAction, ViewerBindings, ViewerPresetId } from './viewer-controls';

export const VIEWER_PRESET_PREF   = 'opennuts.viewer.controls.preset';
export const VIEWER_BINDINGS_PREF = 'opennuts.viewer.controls.bindings';

/**
 * Preference keys for the AxisPilot overlay. Defaults are baked into
 * ``readAxisPilotPreferences`` below; the schema published with these
 * keys exposes the same defaults to the IDE preferences UI.
 */
export const AXISPILOT_VISIBLE_PREF        = 'opennuts.viewer.axispilot.visible';
export const AXISPILOT_SIZE_PREF           = 'opennuts.viewer.axispilot.size';
export const AXISPILOT_SNAP_DRAG_PREF      = 'opennuts.viewer.axispilot.snapWhileDragging';
export const AXISPILOT_FACE_PROJECTION_PREF = 'opennuts.viewer.axispilot.faceClickProjection';
export const AXISPILOT_FIT_ON_VIEW_PREF    = 'opennuts.viewer.axispilot.fitOnViewChange';

/**
 * Preference keys for the GridPilot world-space grid overlay. Each
 * cardinal plane has its own enable flag so users can show only the
 * planes that match their working CAD orientation; ``bounded``
 * picks between an infinite grid that fades with camera distance
 * and a rectangle clipped to ~2x the loaded scene's projection
 * (with a darker rim + tick labels on the outside).
 */
export const GRIDPILOT_XY_PREF      = 'opennuts.viewer.gridpilot.xyEnabled';
export const GRIDPILOT_YZ_PREF      = 'opennuts.viewer.gridpilot.yzEnabled';
export const GRIDPILOT_ZX_PREF      = 'opennuts.viewer.gridpilot.zxEnabled';
export const GRIDPILOT_BOUNDED_PREF = 'opennuts.viewer.gridpilot.bounded';

/** All preset ids exposed in the schema enum. Keep in sync with PRESETS. */
const PRESET_IDS: ViewerPresetId[] = [
    'opennuts-default',
    'altium-2d',
    'altium-3d',
    'solidworks',
    'pattern-a',
    'pattern-b',
    'custom',
];

const PRESET_DESCRIPTIONS: Record<ViewerPresetId, string> = {
    'opennuts-default': 'OpenNuts default (MMB orbit, RMB pan, wheel zoom; common to most CAD).',
    'altium-2d':        'Altium Designer 2D PCB layout (RMB pan, Ctrl+RMB zoom).',
    'altium-3d':        'Altium Designer 3D view (MMB zoom, RMB pan, Shift+RMB orbit).',
    'solidworks':       'SolidWorks (MMB orbit, Ctrl+MMB pan, wheel zoom).',
    'pattern-a':        'MMB-orbit pattern (MMB orbit, Shift+MMB pan, Ctrl+MMB dolly).',
    'pattern-b':        'Autodesk-style (MMB pan, Shift+MMB orbit, wheel zoom).',
    'custom':           'Ignore presets; use the bindings map verbatim.',
};

const ACTIONS: ViewerAction[] = ['orbit', 'pan', 'zoom', 'select', 'none'];

export const VIEWER_PREFERENCES_SCHEMA: PreferenceSchema = {
    title: 'OpenNuts 3D Viewer',
    properties: {
        [VIEWER_PRESET_PREF]: {
            type: 'string',
            enum: PRESET_IDS,
            enumDescriptions: PRESET_IDS.map(id => PRESET_DESCRIPTIONS[id]),
            default: DEFAULT_PRESET,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Built-in mouse + modifier mapping for the 3D viewer. Choose a preset that matches the CAD tool you are most familiar with, ' +
                'or set this to `custom` and define every binding under `opennuts.viewer.controls.bindings`. ' +
                'Individual bindings from any preset can be overridden via `opennuts.viewer.controls.bindings` without leaving the preset.',
        },
        [VIEWER_BINDINGS_PREF]: {
            type: 'object',
            default: {},
            additionalProperties: {
                type: 'string',
                enum: ACTIONS,
            },
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Per-binding overrides for the 3D viewer, layered on top of `opennuts.viewer.controls.preset`. ' +
                'Each key has the form `[alt+][ctrl+][shift+](lmb|mmb|rmb|wheel)` (modifiers always in that order, lowercase). ' +
                'Each value is one of `orbit`, `pan`, `zoom`, `select`, `none`. Examples: ' +
                '`"shift+lmb": "orbit"`, `"ctrl+wheel": "none"`, `"alt+rmb": "zoom"`. ' +
                'For `select`, bare LMB picks the object under the cursor; Alt+LMB picks the face under the cursor; ' +
                'Ctrl+LMB toggles, Shift+LMB adds, and clicking on empty space deselects everything. ' +
                'Bindings not listed here fall through to the preset.',
        },
        [AXISPILOT_VISIBLE_PREF]: {
            type: 'boolean',
            default: true,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Show the AxisPilot overlay in the top-right corner of every 3D viewer. ' +
                'The overlay can be toggled from the viewer toolbar dropdown without flipping this preference.',
        },
        [AXISPILOT_SIZE_PREF]: {
            type: 'number',
            default: 144,
            minimum: 80,
            maximum: 320,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Side length, in CSS pixels, of the AxisPilot overlay. The cube is square; it scales as a unit ' +
                'and so does the surrounding rim of arrows / roll handles / home icon.',
        },
        [AXISPILOT_SNAP_DRAG_PREF]: {
            type: 'boolean',
            default: true,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'When enabled, releasing a click-drag on the AxisPilot animates the camera to the closest preset view ' +
                '(face / edge / corner). When disabled, the camera stays at the freely-orbited orientation.',
        },
        [AXISPILOT_FACE_PROJECTION_PREF]: {
            type: 'string',
            enum: ['perspective', 'orthographic'],
            default: 'perspective',
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Projection used when the AxisPilot navigates to an axis-aligned face. `perspective` keeps the current ' +
                'projection; `orthographic` switches the main view to orthographic for face clicks (and back to ' +
                'perspective for edge / corner / home / orbit-restored views).',
        },
        [AXISPILOT_FIT_ON_VIEW_PREF]: {
            type: 'boolean',
            default: true,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'When enabled, clicking an AxisPilot region also re-frames the camera around the current selection ' +
                '(or the full scene if nothing is selected). When disabled, the camera angle changes but the ' +
                'orbit target / distance stay the same.',
        },
        [GRIDPILOT_XY_PREF]: {
            type: 'boolean',
            default: false,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Show the world-aligned grid on the X-Y plane (Z=0). Toggleable from the GridPilot toolbar dropdown.',
        },
        [GRIDPILOT_YZ_PREF]: {
            type: 'boolean',
            default: false,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Show the world-aligned grid on the Y-Z plane (X=0). Toggleable from the GridPilot toolbar dropdown.',
        },
        [GRIDPILOT_ZX_PREF]: {
            type: 'boolean',
            default: false,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'Show the world-aligned grid on the Z-X plane (Y=0). Toggleable from the GridPilot toolbar dropdown.',
        },
        [GRIDPILOT_BOUNDED_PREF]: {
            type: 'boolean',
            default: false,
            title: 'OpenNuts 3D Viewer',
            markdownDescription:
                'When enabled, each visible grid is clipped to a rectangle roughly twice the loaded scene\'s ' +
                'projection on that plane, framed by a darker border, and labelled with major-axis tick values on ' +
                'the outside. When disabled, the grid is drawn as an infinite plane that fades with camera distance.',
        },
    },
};

/** Options consumed by the viewer widget for the AxisPilot. */
export interface AxisPilotPreferences {
    visible:         boolean;
    size:            number;
    snapWhileDragging: boolean;
    faceClickProjection: 'perspective' | 'orthographic';
    fitOnViewChange: boolean;
}

/** Read all AxisPilot preferences with the same defaults as the schema. */
export function readAxisPilotPreferences(preferences: PreferenceService): AxisPilotPreferences {
    return {
        visible:               preferences.get<boolean>(AXISPILOT_VISIBLE_PREF, true),
        size:                  preferences.get<number>(AXISPILOT_SIZE_PREF, 144),
        snapWhileDragging:     preferences.get<boolean>(AXISPILOT_SNAP_DRAG_PREF, true),
        faceClickProjection:   preferences.get<'perspective' | 'orthographic'>(
            AXISPILOT_FACE_PROJECTION_PREF, 'perspective'),
        fitOnViewChange:       preferences.get<boolean>(AXISPILOT_FIT_ON_VIEW_PREF, true),
    };
}

/**
 * GridPilot preferences as consumed by the viewer widget. Matches
 * the shape of ``GridPilotOptions`` on ``WebGLViewer`` so the
 * widget can ``viewer.setGridOptions(prefs)`` without copying.
 */
export interface GridPilotPreferences {
    xyEnabled: boolean;
    yzEnabled: boolean;
    zxEnabled: boolean;
    bounded:   boolean;
}

/** Read all GridPilot preferences with the same defaults as the schema. */
export function readGridPilotPreferences(preferences: PreferenceService): GridPilotPreferences {
    return {
        xyEnabled: preferences.get<boolean>(GRIDPILOT_XY_PREF,      false),
        yzEnabled: preferences.get<boolean>(GRIDPILOT_YZ_PREF,      false),
        zxEnabled: preferences.get<boolean>(GRIDPILOT_ZX_PREF,      false),
        bounded:   preferences.get<boolean>(GRIDPILOT_BOUNDED_PREF, false),
    };
}

/** Inversify helper. Mirror of ``bindOpenNutsAiPreferences``. */
export function bindOpenNutsViewerPreferences(bind: interfaces.Bind): void {
    bind(PreferenceContribution).toConstantValue({ schema: VIEWER_PREFERENCES_SCHEMA });
}

/** Read the (preset, overrides) pair from a Theia PreferenceService. */
export function readViewerPreferences(
    preferences: PreferenceService,
): { preset: ViewerPresetId; bindings: ViewerBindings } {
    const preset   = preferences.get<ViewerPresetId>(VIEWER_PRESET_PREF,   DEFAULT_PRESET);
    const bindings = preferences.get<ViewerBindings>(VIEWER_BINDINGS_PREF, {});
    return { preset, bindings };
}

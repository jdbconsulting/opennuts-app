/**
 * Mouse + modifier → 3D viewer action mapping.
 *
 * The renderer exposes three drag actions (orbit, pan, zoom) plus a
 * passive ``none``. The widget chooses which one to run from the
 * (button, modifier-set) the user pressed, looked up in a flat binding
 * map keyed by canonical strings of the form
 *
 *     ``[alt+][ctrl+][shift+](lmb|mmb|rmb|wheel)``
 *
 * The map is materialised at runtime from a built-in preset
 * (``preset``) plus a user override object (``bindings``) so each user
 * can match the muscle memory of their CAD tool of choice without
 * forking the IDE. Preset + override are settings, see
 * ``viewer-preferences.ts``.
 *
 * Presets here mirror the tables in ``opennuts-app/README.md`` --
 * the UX goal is one default that resembles every major CAD package
 * at once, with named presets so users can flip to the exact behaviour
 * of Altium / SolidWorks / a generic MMB-orbit or Autodesk-style layout.
 */

/**
 * Actions the renderer responds to on a mouse press / drag / wheel.
 *
 *  - ``orbit`` / ``pan`` / ``zoom``: drag-driven camera moves.
 *  - ``select``: dispatch to the selection system on press. The widget
 *    reads ``Ctrl`` / ``Shift`` / ``Alt`` from the same event at
 *    dispatch time to decide *what* to do (replace vs toggle vs add,
 *    object vs face), so a single ``select`` action covers every
 *    combination without proliferating bindings.
 *  - ``none``: no-op sentinel; unmapped keys fall through to it.
 */
export type ViewerAction = 'orbit' | 'pan' | 'zoom' | 'select' | 'none';

/** Mouse button used by the binding system. */
export type ViewerButton = 'lmb' | 'mmb' | 'rmb' | 'wheel';

/** Modifier key state captured from a pointer / wheel event. */
export interface ViewerModifiers {
    alt:   boolean;
    ctrl:  boolean;
    shift: boolean;
}

/** Flat binding map. Keys are produced by ``bindingKey`` below. */
export type ViewerBindings = Partial<Record<string, ViewerAction>>;

/** Preset identifier. ``custom`` means "use ``bindings`` alone, ignore presets". */
export type ViewerPresetId =
    | 'opennuts-default'
    | 'altium-2d'
    | 'altium-3d'
    | 'solidworks'
    | 'pattern-a'
    | 'pattern-b'
    | 'custom';

/**
 * Build a canonical binding key from a button + modifier set.
 * Modifier order is fixed (alt, ctrl, shift) so the encoding is
 * deterministic and easy to type by hand in user settings.
 */
export function bindingKey(button: ViewerButton, mods: ViewerModifiers): string {
    const parts: string[] = [];
    if (mods.alt)   parts.push('alt');
    if (mods.ctrl)  parts.push('ctrl');
    if (mods.shift) parts.push('shift');
    parts.push(button);
    return parts.join('+');
}

/** Translate a ``PointerEvent``'s ``button`` field to our enum. */
export function buttonFromPointerEvent(buttonIndex: number): ViewerButton | undefined {
    switch (buttonIndex) {
        case 0: return 'lmb';
        case 1: return 'mmb';
        case 2: return 'rmb';
        default: return undefined;
    }
}

/** Look up the action bound to ``(button, mods)``. Returns ``'none'`` for unmapped. */
export function resolveAction(
    bindings: ViewerBindings,
    button: ViewerButton,
    mods: ViewerModifiers,
): ViewerAction {
    return bindings[bindingKey(button, mods)] ?? 'none';
}

/** Default preset id used when settings haven't been touched yet. */
export const DEFAULT_PRESET: ViewerPresetId = 'opennuts-default';

/**
 * Built-in presets. Each is a complete binding map (we don't layer
 * presets) so flipping the preset is a clean cutover with no surprise
 * carry-over from the previous one.
 *
 * Notes on translation from the 2D Altium preset to the 3D viewer:
 * wheel-driven pan-vertical / pan-horizontal and the
 * Ctrl+Shift+Wheel layer-swap have no meaningful 3D equivalent, so
 * those slots are dropped (they fall through to ``'none'``).
 */
export const PRESETS: Record<Exclude<ViewerPresetId, 'custom'>, ViewerBindings> = {
    'opennuts-default': {
        // LMB selects -- bare LMB = object, Alt+LMB = face. The widget
        // re-reads Ctrl / Shift on the same press to decide whether
        // the click replaces, toggles, or adds to the current
        // selection, so we list every modifier permutation that
        // contains LMB to keep the dispatch lookup an exact-match key
        // (no modifier-aware fallback in ``resolveAction``).
        'lmb':                'select',
        'alt+lmb':            'select',
        'ctrl+lmb':           'select',
        'shift+lmb':          'select',
        'alt+ctrl+lmb':       'select',
        'alt+shift+lmb':      'select',
        'ctrl+shift+lmb':     'select',
        'alt+ctrl+shift+lmb': 'select',
        'mmb':         'orbit',
        'rmb':         'pan',
        'wheel':       'zoom',
        'ctrl+mmb':    'pan',
        'ctrl+rmb':    'zoom',
        'ctrl+wheel':  'zoom',
        'shift+mmb':   'pan',
        'shift+rmb':   'orbit',
    },
    'altium-2d': {
        // 2D PCB layout in Altium. Carries over the buttons; wheel-pan
        // is intentionally dropped (3D viewer has no in-plane axis).
        'rmb':         'pan',
        'ctrl+rmb':    'zoom',
        'ctrl+wheel':  'zoom',
    },
    'altium-3d': {
        'mmb':         'zoom',
        'rmb':         'pan',
        'ctrl+rmb':    'zoom',
        'ctrl+wheel':  'zoom',
        'shift+rmb':   'orbit',
    },
    'solidworks': {
        'mmb':         'orbit',
        'wheel':       'zoom',
        'ctrl+mmb':    'pan',
    },
    'pattern-a': {
        // Generic MMB-orbit pattern. Dolly is folded into zoom because
        // our zoom call is already a camera-to-target dolly.
        'mmb':         'orbit',
        'wheel':       'zoom',
        'ctrl+mmb':    'zoom',
        'shift+mmb':   'pan',
    },
    'pattern-b': {
        // Autodesk-style: MMB pans by default; shift turns it into orbit.
        'mmb':         'pan',
        'wheel':       'zoom',
        'shift+mmb':   'orbit',
    },
};

/**
 * Materialise the effective binding map for a (preset, overrides) pair.
 * ``overrides`` wins over the preset entry-by-entry. When preset is
 * ``custom`` the map is just ``overrides``.
 */
export function resolveBindings(preset: ViewerPresetId, overrides: ViewerBindings): ViewerBindings {
    if (preset === 'custom') return { ...overrides };
    const base = PRESETS[preset] ?? PRESETS[DEFAULT_PRESET as Exclude<ViewerPresetId, 'custom'>];
    return { ...base, ...overrides };
}

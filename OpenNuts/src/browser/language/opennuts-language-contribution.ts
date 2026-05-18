/**
 * Registers the ``opennuts`` language with Monaco: language id + file
 * association, a configuration (brackets/comments/auto-closing) and a
 * Monarch tokenizer that drives the syntax highlighting.
 *
 * The contribution also runs a debounced diagnostics pass on every
 * editor change: it calls GmkService.parse() on the current text and
 * converts the kernel's diagnostics into Monaco markers (which Theia's
 * problems view picks up automatically).
 */

import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { ILogger } from '@theia/core/lib/common/logger';
import * as monaco from '@theia/monaco-editor-core';

import { GmkService } from '../kernel/gmk-service';
import { GmkDiagnostic } from '../../common/gmk-protocol';

export const OPENNUTS_LANGUAGE_ID = 'opennuts';
const DIAGNOSTIC_OWNER = 'opennuts';
const DEBOUNCE_MS = 200;

@injectable()
export class OpenNutsLanguageContribution implements FrontendApplicationContribution {

    @inject(GmkService)
    protected readonly gmk!: GmkService;

    @inject(ILogger)
    protected readonly logger!: ILogger;

    protected disposables = new DisposableCollection();
    protected pendingTimers = new Map<monaco.editor.ITextModel, ReturnType<typeof setTimeout>>();

    @postConstruct()
    protected init(): void {
        this.registerLanguage();
        this.attachDiagnostics();
    }

    /**
     * Theia calls onStart after the layout is restored. We've already
     * registered the language eagerly in postConstruct; this hook is
     * present so the contribution shows up in Theia's lifecycle.
     */
    onStart(): void {
        // Nothing to do -- registration happened on construction.
    }

    // ---------------------------------------------------------------
    // Language definition.
    // ---------------------------------------------------------------
    protected registerLanguage(): void {
        monaco.languages.register({
            id: OPENNUTS_LANGUAGE_ID,
            extensions: ['.opennuts'],
            aliases: ['OpenNuts', 'opennuts'],
            mimetypes: ['text/x-opennuts'],
        });

        monaco.languages.setLanguageConfiguration(OPENNUTS_LANGUAGE_ID, {
            comments: { lineComment: '//', blockComment: ['/*', '*/'] },
            brackets: [['{', '}'], ['[', ']'], ['(', ')']],
            autoClosingPairs: [
                { open: '{', close: '}' },
                { open: '[', close: ']' },
                { open: '(', close: ')' },
                { open: '"', close: '"', notIn: ['string'] },
            ],
            surroundingPairs: [
                { open: '{', close: '}' },
                { open: '[', close: ']' },
                { open: '(', close: ')' },
                { open: '"', close: '"' },
            ],
            indentationRules: {
                increaseIndentPattern: /\{[^}"']*$/,
                decreaseIndentPattern: /^\s*\}/,
            },
        });

        monaco.languages.setMonarchTokensProvider(OPENNUTS_LANGUAGE_ID, {
            defaultToken: '',
            tokenPostfix: '.opennuts',
            keywords: [
                'unit', 'tolerance', 'body', 'at', 'axis',
                'true', 'false',
            ],
            primitives: [
                'box', 'sphere', 'cylinder', 'cone', 'torus',
            ],
            operators: [
                'union', 'intersect', 'subtract',
            ],
            units: [
                'mm', 'cm', 'm', 'um', 'in', 'ft', 'inch', 'foot', 'meter',
                'centimeter', 'millimeter',
            ],
            symbols: /[=,;:(){}\[\]]/,
            tokenizer: {
                root: [
                    [/\/\/.*$/,    'comment'],
                    [/\/\*/,       'comment', '@blockComment'],
                    [/"([^"\\]|\\.)*"/, 'string'],
                    [/-?\d+\.\d+([eE][+-]?\d+)?/, 'number.float'],
                    [/-?\d+/,                     'number'],
                    [/[a-zA-Z_][\w]*/, {
                        cases: {
                            '@keywords':   'keyword',
                            '@primitives': 'keyword.primitive',
                            '@operators':  'keyword.operator',
                            '@units':      'type.identifier',
                            '@default':    'identifier',
                        }
                    }],
                    [/@symbols/, 'delimiter'],
                    [/\s+/, 'white'],
                ],
                blockComment: [
                    [/[^/*]+/, 'comment'],
                    [/\*\//,   'comment', '@pop'],
                    [/[/*]/,   'comment'],
                ],
            },
        });
    }

    // ---------------------------------------------------------------
    // Diagnostics wiring.
    // ---------------------------------------------------------------
    protected attachDiagnostics(): void {
        const visit = (model: monaco.editor.ITextModel) => {
            if (model.getLanguageId() === OPENNUTS_LANGUAGE_ID) {
                this.observe(model);
            }
        };
        monaco.editor.getModels().forEach(visit);
        this.disposables.push(monaco.editor.onDidCreateModel(visit));
        this.disposables.push(monaco.editor.onDidChangeModelLanguage(({ model }) => visit(model)));
    }

    protected observe(model: monaco.editor.ITextModel): void {
        const reparse = () => {
            const t = this.pendingTimers.get(model);
            if (t) clearTimeout(t);
            const timer = setTimeout(() => {
                this.pendingTimers.delete(model);
                this.parseAndMark(model).catch((e) => {
                    this.logger.warn('OpenNuts diagnostics failed', e as Error);
                });
            }, DEBOUNCE_MS);
            this.pendingTimers.set(model, timer);
        };
        // Run once now and on every content change.
        reparse();
        const sub = model.onDidChangeContent(reparse);
        const willDispose = model.onWillDispose(() => {
            sub.dispose();
            willDispose.dispose();
            monaco.editor.setModelMarkers(model, DIAGNOSTIC_OWNER, []);
            const t = this.pendingTimers.get(model);
            if (t) { clearTimeout(t); this.pendingTimers.delete(model); }
        });
        this.disposables.pushAll([sub, willDispose]);
    }

    protected async parseAndMark(model: monaco.editor.ITextModel): Promise<void> {
        if (model.isDisposed()) return;
        const source = model.getValue();
        let diagnostics: GmkDiagnostic[];
        try {
            const result = await this.gmk.parse(source);
            diagnostics = result.diagnostics;
        } catch (e) {
            // If the kernel hasn't loaded yet, treat as "no diagnostics
            // available" rather than crashing the editor.
            monaco.editor.setModelMarkers(model, DIAGNOSTIC_OWNER, []);
            this.logger.warn('parse failed', e as Error);
            return;
        }
        if (model.isDisposed()) return;
        const markers = diagnostics.map(d => this.toMarker(d, model));
        monaco.editor.setModelMarkers(model, DIAGNOSTIC_OWNER, markers);
    }

    protected toMarker(d: GmkDiagnostic, model: monaco.editor.ITextModel): monaco.editor.IMarkerData {
        const line = Math.max(1, d.line);
        const column = Math.max(1, d.column);
        const lineLen = model.getLineLength(Math.min(line, model.getLineCount())) || 1;
        const endColumn = Math.min(column + Math.max(1, d.length), lineLen + 1);
        return {
            severity:        this.severity(d.severity),
            startLineNumber: line,
            startColumn:     column,
            endLineNumber:   line,
            endColumn,
            message:         d.message,
            code:            d.code,
            source:          DIAGNOSTIC_OWNER,
        };
    }
    protected severity(s: GmkDiagnostic['severity']): monaco.MarkerSeverity {
        switch (s) {
            case 'error':   return monaco.MarkerSeverity.Error;
            case 'warning': return monaco.MarkerSeverity.Warning;
            case 'info':    return monaco.MarkerSeverity.Info;
            case 'hint':    return monaco.MarkerSeverity.Hint;
        }
    }
}

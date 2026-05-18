/**
 * Registers the ``schemlang`` language with Monaco: language id + file
 * association, a configuration (brackets/comments/auto-closing) and a
 * Monarch tokenizer for syntax highlighting that mirrors the upstream
 * SchemLang VS Code extension's TextMate grammar.
 *
 * The contribution also runs a debounced diagnostics pass on every
 * editor change: it calls SchemlangService.check() on the current text
 * and converts the LSP-style diagnostics into Monaco markers (which
 * Theia's problems view picks up automatically).
 */

import { injectable, inject, postConstruct } from '@theia/core/shared/inversify';
import { FrontendApplicationContribution } from '@theia/core/lib/browser';
import { DisposableCollection } from '@theia/core/lib/common/disposable';
import { ILogger } from '@theia/core/lib/common/logger';
import * as monaco from '@theia/monaco-editor-core';

import { SchemlangService } from './schemlang-service';
import { SchemlangDiagnostic } from '../../common/schemlang-protocol';

export const SCHEMLANG_LANGUAGE_ID = 'schemlang';
const DIAGNOSTIC_OWNER = 'schemlang';
const DEBOUNCE_MS = 200;

@injectable()
export class SchemlangLanguageContribution implements FrontendApplicationContribution {

    @inject(SchemlangService)
    protected readonly schemlang!: SchemlangService;

    @inject(ILogger)
    protected readonly logger!: ILogger;

    protected disposables = new DisposableCollection();
    protected pendingTimers = new Map<monaco.editor.ITextModel, ReturnType<typeof setTimeout>>();

    @postConstruct()
    protected init(): void {
        this.registerLanguage();
        this.attachDiagnostics();
    }

    onStart(): void {
        // Nothing to do -- registration happened on construction.
    }

    // ---------------------------------------------------------------
    // Language definition.
    // ---------------------------------------------------------------
    protected registerLanguage(): void {
        monaco.languages.register({
            id:         SCHEMLANG_LANGUAGE_ID,
            extensions: ['.schemlang'],
            aliases:    ['SchemLang', 'schemlang', 'Schemlang'],
            mimetypes:  ['text/x-schemlang'],
        });

        monaco.languages.setLanguageConfiguration(SCHEMLANG_LANGUAGE_ID, {
            comments: { lineComment: '#', blockComment: ['#:', ':#'] },
            brackets: [['{', '}'], ['[', ']'], ['(', ')'], ['<', '>']],
            autoClosingPairs: [
                { open: '{', close: '}' },
                { open: '[', close: ']' },
                { open: '(', close: ')' },
                { open: '<', close: '>' },
                { open: '"', close: '"', notIn: ['string'] },
            ],
            surroundingPairs: [
                { open: '{', close: '}' },
                { open: '[', close: ']' },
                { open: '(', close: ')' },
                { open: '<', close: '>' },
                { open: '"', close: '"' },
            ],
            indentationRules: {
                // SchemLang uses Python-style indentation: any line
                // ending with ``:`` introduces an indented block.
                increaseIndentPattern: /^.*:\s*(#.*)?$/,
                decreaseIndentPattern: /^\s*$/,
            },
        });

        monaco.languages.setMonarchTokensProvider(SCHEMLANG_LANGUAGE_ID, {
            defaultToken:  '',
            tokenPostfix:  '.schemlang',
            // Subset of token kinds the lexer recognises; we just need
            // enough for highlighting -- the WASM lexer is the source
            // of truth for the parser.
            keywords: [
                'include', 'as', 'only',
                'define', 'alias', 'where', 'prefer',
                'wrapper', 'soft', 'weight',
                'designators', 'designators_lock', 'start_at',
                'reserve', 'prefix',
                'designator', 'designator_prefix', 'description',
                'hint', 'constraint', 'over',
                'generate', 'for', 'if', 'else',
                'match', 'case', 'default', 'in', 'use',
                'pin', 'swap_group', 'raw_pin',
                'assume', 'view',
                'lane', 'role', 'port', 'bus', 'bank',
                'pins', 'provides', 'pool', 'per_bus',
                'parameter', 'override', 'remove', 'package',
                'parent', 'derive', 'resolution',
                'drives', 'receives', 'bidir',
                'cardinality', 'extends', 'splice', 'with',
                'host_side', 'peri_side',
                'and', 'or', 'not', 'exists', 'forall',
                'sum', 'max', 'min', 'count', 'avg',
                'any', 'all', 'none', 'prefers',
                'pin_prefer',
            ],
            constants: ['true', 'false'],
            symbols: /[=,;:.@(){}\[\]<>+\-*\/^%]+/,
            tokenizer: {
                root: [
                    [/#:/,           'comment',        '@blockComment'],
                    [/#.*$/,         'comment'],
                    [/"([^"\\]|\\.)*"/, 'string'],
                    // <Sigil> circuits, {Sigil} parts, [Sigil] footprints.
                    [/<[A-Za-z_][\w\-]*>/, 'type.identifier.circuit'],
                    [/\{[A-Za-z_][\w\-]*\}/, 'type.identifier.part'],
                    [/\[[A-Za-z_][\w\-]*\]/, 'type.identifier.footprint'],
                    // Numeric literals with optional unit suffix.
                    [/-?\d+(\.\d+)?([eE][+-]?\d+)?[a-zA-ZµΩ%]*\b/, 'number'],
                    [/[A-Za-z_][\w]*/, {
                        cases: {
                            '@keywords':  'keyword',
                            '@constants': 'keyword.constant',
                            '@default':   'identifier',
                        }
                    }],
                    // Multi-char operators first.
                    [/<->/,    'operator'],
                    [/=>/,     'operator'],
                    [/\+\/-/,  'operator'],
                    [/==|!=|<=|>=/, 'operator'],
                    [/[+\-*/^%=<>]/, 'operator'],
                    [/[(){}\[\]]/,   'delimiter'],
                    [/[,;:.@]/,      'delimiter'],
                    [/\s+/, 'white'],
                ],
                blockComment: [
                    [/[^:#]+/, 'comment'],
                    [/:#/,     'comment', '@pop'],
                    [/[:#]/,   'comment'],
                ],
            },
        });
    }

    // ---------------------------------------------------------------
    // Diagnostics wiring.
    // ---------------------------------------------------------------
    protected attachDiagnostics(): void {
        const visit = (model: monaco.editor.ITextModel) => {
            if (model.getLanguageId() === SCHEMLANG_LANGUAGE_ID) {
                this.observe(model);
            }
        };
        monaco.editor.getModels().forEach(visit);
        this.disposables.push(monaco.editor.onDidCreateModel(visit));
        this.disposables.push(monaco.editor.onDidChangeModelLanguage(({ model }) => visit(model)));
    }

    protected observe(model: monaco.editor.ITextModel): void {
        const recheck = () => {
            const t = this.pendingTimers.get(model);
            if (t) clearTimeout(t);
            const timer = setTimeout(() => {
                this.pendingTimers.delete(model);
                this.checkAndMark(model).catch((e) => {
                    this.logger.warn('SchemLang diagnostics failed', e as Error);
                });
            }, DEBOUNCE_MS);
            this.pendingTimers.set(model, timer);
        };
        recheck();
        const sub = model.onDidChangeContent(recheck);
        const willDispose = model.onWillDispose(() => {
            sub.dispose();
            willDispose.dispose();
            monaco.editor.setModelMarkers(model, DIAGNOSTIC_OWNER, []);
            const t = this.pendingTimers.get(model);
            if (t) { clearTimeout(t); this.pendingTimers.delete(model); }
        });
        this.disposables.pushAll([sub, willDispose]);
    }

    protected async checkAndMark(model: monaco.editor.ITextModel): Promise<void> {
        if (model.isDisposed()) return;
        const source = model.getValue();
        const filename = (() => {
            try {
                const uriPath = model.uri.path;
                const slash = uriPath.lastIndexOf('/');
                return slash >= 0 ? uriPath.substring(slash + 1) : uriPath;
            } catch { return '<input>.schemlang'; }
        })();
        let diagnostics: SchemlangDiagnostic[];
        try {
            const result = await this.schemlang.check(source, filename);
            diagnostics = result.diagnostics;
        } catch (e) {
            // If the kernel hasn't loaded yet, treat as "no diagnostics
            // available" rather than crashing the editor.
            monaco.editor.setModelMarkers(model, DIAGNOSTIC_OWNER, []);
            this.logger.warn('SchemLang check failed', e as Error);
            return;
        }
        if (model.isDisposed()) return;
        const markers = diagnostics.map(d => this.toMarker(d, model));
        monaco.editor.setModelMarkers(model, DIAGNOSTIC_OWNER, markers);
    }

    protected toMarker(d: SchemlangDiagnostic, model: monaco.editor.ITextModel): monaco.editor.IMarkerData {
        const startLine   = Math.max(1, d.line);
        const startColumn = Math.max(1, d.column);
        const endLineRaw  = Math.max(startLine, d.endLine || startLine);
        const endLine     = Math.min(endLineRaw, model.getLineCount());
        const lineLen     = model.getLineLength(endLine) || 1;
        const endColumn   = Math.min(
            Math.max(startColumn + 1, d.endColumn || startColumn + 1),
            lineLen + 1,
        );
        return {
            severity:        this.severity(d.severity),
            startLineNumber: startLine,
            startColumn,
            endLineNumber:   endLine,
            endColumn,
            message:         d.message,
            source:          DIAGNOSTIC_OWNER,
        };
    }

    protected severity(s: SchemlangDiagnostic['severity']): monaco.MarkerSeverity {
        switch (s) {
            case 1:  return monaco.MarkerSeverity.Error;
            case 2:  return monaco.MarkerSeverity.Warning;
            case 3:  return monaco.MarkerSeverity.Info;
            default: return monaco.MarkerSeverity.Error;
        }
    }
}

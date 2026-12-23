/**
 * @license
 * Copyright Google LLC All Rights Reserved.
 *
 * Use of this source code is governed by an MIT-style license that can be
 * found in the LICENSE file at https://angular.dev/license
 */

import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, normalize } from 'node:path';
import {
  type AngularHostOptions,
  type AngularHostResolveKind,
  hasTypeScriptExtension,
} from './angular-host';
import { DeclarationResolver } from './declaration-resolver';

// TODO: Replace these structural types with `import type` from `@angular/compiler/analysis`
// once the package version containing that entry point is adopted.
export type IdKind = 'path' | 'virtual';
export type ModuleFormat = 'ts' | 'tsx' | 'dts' | 'js' | 'jsx';

export interface HostItemError {
  error: string;
}

export interface ResolveRequest {
  importer: string;
  specifier: string;
  kind: 'import' | 're-export' | 'dynamic-import' | 'type-import';
  typeOnly: boolean;
  attributes?: Record<string, string>;
}

export interface ResolveResult {
  id: string;
  idKind: IdKind;
  format?: ModuleFormat;
  external?: boolean;
  code?: string;
}

export interface ResourceRequest {
  containingFile: string;
  url: string;
  kind: 'template' | 'style';
}

export interface ResourceResolveResult {
  id: string;
  idKind?: IdKind;
  code?: string;
}

export interface LoadRequest {
  id: string;
  kind: 'module' | 'template' | 'style';
  external: boolean;
}

export interface LoadResult {
  code: string;
  format?: ModuleFormat;
}

export interface AnalyzerHost {
  resolve(
    requests: readonly ResolveRequest[],
  ): Promise<ReadonlyArray<ResolveResult | HostItemError | null>>;
  load(requests: readonly LoadRequest[]): Promise<ReadonlyArray<LoadResult | HostItemError | null>>;
  resolveResource?(
    requests: readonly ResourceRequest[],
  ): Promise<ReadonlyArray<ResourceResolveResult | HostItemError | null>>;
}

const DECLARATION_FILE_REGEXP = /\.d\.[cm]?ts$/i;
const NODE_MODULES_REGEXP = /[/\\]node_modules[/\\]/;

export type TransformAnalyzerHostOptions = Pick<AngularHostOptions, 'resolve' | 'fileReplacements'>;

/**
 * Adapts {@link AngularHostOptions} and {@link DeclarationResolver} to the batched
 * {@link AnalyzerHost} contract used by the Angular preprocessor's WebAssembly analyzer.
 *
 * Module specifiers are resolved through the bundler's `resolve` callback, with
 * `fileReplacements` applied afterward. External modules, `node_modules` imports, `.d.ts`-only
 * modules, and imports originating from declaration files are resolved to declaration files via
 * {@link DeclarationResolver} without invoking TypeScript.
 */
export class TransformAnalyzerHost implements AnalyzerHost {
  readonly #declarationResolver: DeclarationResolver;
  readonly #fileContents = new Map<string, string>();
  #resolve!: NonNullable<AngularHostOptions['resolve']>;
  #fileReplacements = new Map<string, string>();

  constructor(
    hostOptions: TransformAnalyzerHostOptions,
    declarationResolver: DeclarationResolver = new DeclarationResolver(),
  ) {
    this.#declarationResolver = declarationResolver;
    this.setHostOptions(hostOptions);
  }

  /**
   * Replaces the active build's host options. Must be called at the start of each build when the
   * host is reused across incremental rebuilds so callbacks do not close over a finished build.
   */
  setHostOptions(hostOptions: TransformAnalyzerHostOptions): void {
    if (!hostOptions.resolve) {
      throw new Error(
        'Transform compilation requires a module resolve callback on AngularHostOptions.',
      );
    }

    this.#resolve = hostOptions.resolve;
    this.#fileReplacements = new Map();
    if (hostOptions.fileReplacements) {
      for (const [source, replacement] of Object.entries(hostOptions.fileReplacements)) {
        this.#fileReplacements.set(normalize(source), normalize(replacement));
      }
    }
  }

  /** Returns the cached text of a previously loaded file, if available. */
  getFileContent(filePath: string): string | undefined {
    return this.#fileContents.get(normalize(filePath));
  }

  /**
   * Evicts modified files from the content cache and clears cached `package.json` manifests when
   * any `package.json` file changed.
   */
  invalidate(files: Iterable<string>): void {
    let clearDeclarations = false;
    for (const file of files) {
      const normalized = normalize(file);
      this.#fileContents.delete(normalized);
      if (basename(normalized) === 'package.json') {
        clearDeclarations = true;
      }
    }

    if (clearDeclarations) {
      this.#declarationResolver.clear();
    }
  }

  /** Releases all cached file contents and `package.json` manifests. */
  clear(): void {
    this.#fileContents.clear();
    this.#declarationResolver.clear();
  }

  resolve(
    requests: readonly ResolveRequest[],
  ): Promise<ReadonlyArray<ResolveResult | HostItemError | null>> {
    return Promise.all(requests.map((request) => this.#resolveOne(request)));
  }

  resolveResource(
    requests: readonly ResourceRequest[],
  ): Promise<ReadonlyArray<ResourceResolveResult | HostItemError | null>> {
    return Promise.all(requests.map((request) => this.#resolveResourceOne(request)));
  }

  load(
    requests: readonly LoadRequest[],
  ): Promise<ReadonlyArray<LoadResult | HostItemError | null>> {
    return Promise.all(requests.map((request) => this.#loadOne(request)));
  }

  async #resolveOne(request: ResolveRequest): Promise<ResolveResult | null> {
    if (DECLARATION_FILE_REGEXP.test(request.importer)) {
      return this.#resolveExternalDeclaration(request.specifier, request.importer);
    }

    const kind: AngularHostResolveKind =
      request.kind === 'dynamic-import' ? 'dynamic-import' : 'import-statement';
    const resolved = await this.#resolve(request.specifier, request.importer, kind);

    if (!resolved) {
      // The bundler skips `.d.ts`-only modules; fall back to declaration lookup.
      const declaration = await this.#declarationResolver.resolve(
        request.specifier,
        request.importer,
      );
      if (!declaration) {
        return null;
      }

      const normalized = normalize(declaration);
      const replaced = this.#fileReplacements.get(normalized) ?? normalized;

      return {
        id: replaced,
        idKind: 'path',
        format: 'dts',
        external: NODE_MODULES_REGEXP.test(replaced),
      };
    }

    if (resolved.external) {
      return this.#resolveExternalDeclaration(request.specifier, request.importer);
    }

    const normalized = normalize(resolved.path);
    const replacement = this.#fileReplacements.get(normalized);
    const resolvedPath = replacement ?? normalized;

    if (NODE_MODULES_REGEXP.test(resolvedPath)) {
      return this.#resolveExternalDeclaration(replacement ?? request.specifier, request.importer);
    }

    if (DECLARATION_FILE_REGEXP.test(resolvedPath)) {
      return { id: resolvedPath, idKind: 'path', format: 'dts', external: false };
    }

    return { id: resolvedPath, idKind: 'path', external: false };
  }

  async #resolveExternalDeclaration(
    specifier: string,
    importer: string,
  ): Promise<ResolveResult | null> {
    const declaration = await this.#declarationResolver.resolve(specifier, importer);
    if (!declaration) {
      return null;
    }

    return { id: normalize(declaration), idKind: 'path', format: 'dts', external: true };
  }

  async #resolveResourceOne(request: ResourceRequest): Promise<ResourceResolveResult | null> {
    const resolvedPath = join(dirname(request.containingFile), request.url);

    // Reject TypeScript files used as component resources to avoid confusing downstream errors.
    if (hasTypeScriptExtension(resolvedPath) || !(await isFile(resolvedPath))) {
      return null;
    }

    return { id: resolvedPath, idKind: 'path' };
  }

  async #loadOne(request: LoadRequest): Promise<LoadResult | HostItemError | null> {
    // External stylesheets are read and bundled by the stylesheet bundler via `transformStylesheet`.
    if (request.kind === 'style') {
      return { code: '' };
    }

    const normalized = normalize(request.id);
    const cached = this.#fileContents.get(normalized);
    if (cached !== undefined) {
      return { code: cached };
    }

    try {
      const code = await readFile(normalized, 'utf-8');
      this.#fileContents.set(normalized, code);

      return { code };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return null;
      }

      return { error: error instanceof Error ? error.message : String(error) };
    }
  }
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

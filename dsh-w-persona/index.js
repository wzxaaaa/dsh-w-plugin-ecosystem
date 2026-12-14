/**
 * dsh-w-persona — Host half.
 *
 * Exposes a Typert Remote service `personaManager`:
 *   - getState(): the current custom persona (the saved override, or the
 *     HARNESS DEFAULT captured on first use into a state file) plus the
 *     harness default itself.
 *   - save(text): persist a persona override into a profile-local state file
 *     (`.dsh-w-persona-override.json`). Saving the default text clears the
 *     override instead (clean revert).
 *
 * The override is applied by a GLOBAL `system-prompt/assemble` listener that
 * rewrites the current `deployment:persona-prefix` section (or the legacy
 * `deployment:persona` section). A final request check handles complete-prompt
 * presets. Persona, style and examples share one per-session configuration;
 * saved scope controls whether existing sessions switch on their next request.
 *
 * The plugin deliberately never writes the profile's cordis.patch.yml: the
 * Harness hot-reloads that file, a changed `system-prompt` config reloads the
 * systemPrompt service, and agent-loop (which injects it) restarts and disposes
 * every live session. The client keeps a disposed session's resident instance
 * flagged `removed`, so the workspace's reused blank "new conversation" stayed
 * locked until the app restarted. Older versions stored the override in that
 * patch; such a legacy row is still read (never rewritten) as a fallback.
 */

import {
  createAssistantMessage,
  createUserMessage,
  isAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import { deepFreeze } from '@deepseek-ai/dsh-util-values'
import * as sessionProtocol from '@deepseek-ai/dsh-session'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { createHash, randomUUID } from 'node:crypto'
import { open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { basename, dirname, join } from 'node:path'
import * as yaml from 'js-yaml'
import {
  defaultDialoguePreset,
  normalizeDialoguePreset,
} from './dialogue-preset-core.js'
import {
  defaultPersonaTemplateLibrary,
  deletePersonaTemplate,
  matchingPersonaTemplateId,
  normalizePersonaTemplateLibrary,
  savePersonaTemplate,
} from './persona-template-core.js'
import { personaFromConfig, rewritePersonaAssembly, updatePersonaPatch } from './persona-patch-core.js'
import { migrateLegacyPersona } from './persona-profile-migration.js'
import {
  normalizePersonaSettings, normalizeConfiguration, renderConfiguration,
  sessionConfiguration, enforceRequestPersona, insertDialogueExamples,
  personaBody, personaStyle,
} from './persona-injection-core.js'

var __runInitializers = function (thisArg, initializers, value) {
  var useValue = arguments.length > 2
  for (var i = 0; i < initializers.length; i++) value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg)
  return useValue ? value : void 0
}
var __esDecorate = function (ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
  function accept(f) {
    if (f !== void 0 && typeof f !== 'function') throw new TypeError('Function expected')
    return f
  }
  var kind = contextIn.kind, key = kind === 'getter' ? 'get' : kind === 'setter' ? 'set' : 'value'
  var target = !descriptorIn && ctor ? contextIn['static'] ? ctor : ctor.prototype : null
  var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {})
  var _, done = false
  for (var i = decorators.length - 1; i >= 0; i--) {
    var context = {}
    for (var p in contextIn) context[p] = p === 'access' ? {} : contextIn[p]
    for (var p in contextIn.access) context.access[p] = contextIn.access[p]
    context.addInitializer = function (f) {
      if (done) throw new TypeError('Cannot add initializers after decoration has completed')
      extraInitializers.push(accept(f || null))
    }
    var result = (0, decorators[i])(kind === 'accessor' ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context)
    if (kind === 'accessor') {
      if (result === void 0) continue
      if (result === null || typeof result !== 'object') throw new TypeError('Object expected')
      if (_ = accept(result.get)) descriptor.get = _
      if (_ = accept(result.set)) descriptor.set = _
      if (_ = accept(result.init)) initializers.unshift(_)
    } else if (_ = accept(result)) if (kind === 'field') initializers.unshift(_)
    else descriptor[key] = _
  }
  if (target) Object.defineProperty(target, contextIn.name, descriptor)
  done = true
}

const PATCH_FILE = 'cordis.patch.yml'
const DEFAULT_STATE_FILE = '.dsh-w-persona-default.txt'
const OVERRIDE_STATE_FILE = '.dsh-w-persona-override.json'
const DIALOGUE_STATE_FILE = '.dsh-w-persona-dialogue.json'
const TEMPLATE_STATE_FILE = '.dsh-w-persona-templates.json'
const PROMPT_ROW_ID = 'system-prompt'
const MAX_PERSONA_BYTES = 1024 * 1024
const MAX_DIALOGUE_BYTES = 1024 * 1024
const MAX_TEMPLATE_LIBRARY_BYTES = 16 * 1024 * 1024
const PATCH_LOCK_SUFFIX = '.dsh-w.lock'
const PATCH_LOCK_STALE_MS = 30_000
const PATCH_LOCK_TIMEOUT_MS = 10_000
const DIALOGUE_BYPASS = new WeakSet()

function sleep(ms) {
  return new Promise(resolvePromise => setTimeout(resolvePromise, ms))
}

async function readPatchArray(path) {
  let raw
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return []
    throw error
  }
  if (raw.trim() === '') return []
  const parsed = yaml.load(raw)
  if (parsed == null) return []
  if (!Array.isArray(parsed)) {
    throw new Error('cordis.patch.yml must contain a YAML list; refusing to overwrite it')
  }
  return parsed
}

async function withPatchLock(path, callback) {
  const lockPath = path + PATCH_LOCK_SUFFIX
  const deadline = Date.now() + PATCH_LOCK_TIMEOUT_MS
  let handle
  while (handle === undefined) {
    try {
      const candidate = await open(lockPath, 'wx')
      try {
        await candidate.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8')
        handle = candidate
      } catch (error) {
        await candidate.close().catch(() => {})
        await rm(lockPath, { force: true }).catch(() => {})
        throw error
      }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      try {
        const info = await stat(lockPath)
        if (Date.now() - info.mtimeMs > PATCH_LOCK_STALE_MS) {
          await rm(lockPath, { force: true })
          continue
        }
      } catch (statError) {
        if (!statError || statError.code !== 'ENOENT') throw statError
        continue
      }
      if (Date.now() >= deadline) throw new Error('Timed out waiting to update cordis.patch.yml')
      await sleep(40)
    }
  }
  try {
    return await callback()
  } finally {
    await handle.close().catch(() => {})
    await rm(lockPath, { force: true }).catch(() => {})
  }
}

async function writeJsonAtomic(path, value) {
  const tempPath = join(dirname(path), '.' + basename(path) + '.' + process.pid + '.' + randomUUID() + '.tmp')
  try {
    await writeFile(tempPath, JSON.stringify(value, null, 2) + '\n', 'utf8')
    await rename(tempPath, path)
  } finally {
    await rm(tempPath, { force: true }).catch(() => {})
  }
}

/** Map an expanded Loader child id back to the profile-composition row id. */
function profileEntryId(entryId) {
  const includePrefix = 'include:'
  return entryId.startsWith(includePrefix) ? entryId.slice(includePrefix.length) : entryId
}

let PersonaManagerGateway = (() => {
  let _classSuper = TypertRemoteService
  let _instanceExtraInitializers = []
  let _getState_decorators
  let _save_decorators
  let _saveDialoguePreset_decorators
  let _saveConfiguration_decorators
  let _saveTemplate_decorators
  let _deleteTemplate_decorators
  let _applyTemplate_decorators
  return class PersonaManagerGateway extends _classSuper {
    static {
      const _metadata = typeof Symbol === 'function' && Symbol.metadata ? Object.create(_classSuper[Symbol.metadata] ?? null) : void 0
      _getState_decorators = [Remote('getState')]
      __esDecorate(this, null, _getState_decorators, {
        kind: 'method', name: 'getState', static: false, private: false,
        access: { has: (obj) => 'getState' in obj, get: (obj) => obj.getState },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      _save_decorators = [Remote('save')]
      __esDecorate(this, null, _save_decorators, {
        kind: 'method', name: 'save', static: false, private: false,
        access: { has: (obj) => 'save' in obj, get: (obj) => obj.save },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      _saveDialoguePreset_decorators = [Remote('saveDialoguePreset')]
      __esDecorate(this, null, _saveDialoguePreset_decorators, {
        kind: 'method', name: 'saveDialoguePreset', static: false, private: false,
        access: { has: (obj) => 'saveDialoguePreset' in obj, get: (obj) => obj.saveDialoguePreset },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      _saveConfiguration_decorators = [Remote('saveConfiguration')]
      __esDecorate(this, null, _saveConfiguration_decorators, {
        kind: 'method', name: 'saveConfiguration', static: false, private: false,
        access: { has: (obj) => 'saveConfiguration' in obj, get: (obj) => obj.saveConfiguration },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      _saveTemplate_decorators = [Remote('saveTemplate')]
      __esDecorate(this, null, _saveTemplate_decorators, {
        kind: 'method', name: 'saveTemplate', static: false, private: false,
        access: { has: (obj) => 'saveTemplate' in obj, get: (obj) => obj.saveTemplate },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      _deleteTemplate_decorators = [Remote('deleteTemplate')]
      __esDecorate(this, null, _deleteTemplate_decorators, {
        kind: 'method', name: 'deleteTemplate', static: false, private: false,
        access: { has: (obj) => 'deleteTemplate' in obj, get: (obj) => obj.deleteTemplate },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      _applyTemplate_decorators = [Remote('applyTemplate')]
      __esDecorate(this, null, _applyTemplate_decorators, {
        kind: 'method', name: 'applyTemplate', static: false, private: false,
        access: { has: (obj) => 'applyTemplate' in obj, get: (obj) => obj.applyTemplate },
        metadata: _metadata,
      }, null, _instanceExtraInitializers)
      if (_metadata) Object.defineProperty(this, Symbol.metadata, { enumerable: true, configurable: true, writable: true, value: _metadata })
    }

    static inject = ['loader', 'llm']

    constructor(ctx) {
      super(ctx, 'personaManager')
      __runInitializers(this, _instanceExtraInitializers)

      // undefined = not yet read, null = no override, string = saved override.
      this._customPersona = undefined
      // undefined = not yet read; true when an older version left its
      // override in cordis.patch.yml.
      this._legacyPatchOverride = undefined
      // New-only retains a whole runtime snapshot; immediate updates the whole
      // snapshot at the next assembly. Never mix new prose with old examples.
      this._sessionConfigurations = new Map()
      this._sessionAssemblies = new Map()
      this._injectionStatus = { state: 'pending' }
      this._mutationTail = Promise.resolve()

      // The `system-prompt` config override alone is NOT enough: every shipped
      // agent preset mounts its own `@deepseek-ai/dsh-persona` row that SHADOWS
      // the deployment persona for that session. A global (untagged) assemble
      // listener is admitted by `scopeTarget` for every assembly, so we rewrite
      // the assembled persona section to the saved override on each model turn.
      // `next()` returns the downstream (inner) result, so we patch that value
      // and return it as authoritative.
      const self = this
      this.ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        try {
          const assembled = await next()
          if (!context.agent || !assembled || !Array.isArray(assembled.sections)) return assembled
          const key = String(context.agent.id)
          const config = await self.getSessionConfiguration(key)
          const rendered = renderConfiguration(config, assembled.variables)
          const original = assembled.sections.find(section => ['deployment:persona-prefix', 'deployment:persona'].includes(section.name))
          let originalPrefix = original?.text
          if (original && original.interpolate !== false) {
            originalPrefix = original.text.replace(/\{\{([^{}]*)\}\}/g, (match, key) => assembled.variables[key.trim()] ?? match)
          }
          self._sessionAssemblies.set(key, { rendered, originalPrefix })
          let result = rendered.persona === null ? assembled : rewritePersonaAssembly(assembled, personaBody(rendered.persona))
          if (rendered.persona !== null) result = { ...result, sections: result.sections.map(section =>
            ['deployment:persona-prefix', 'deployment:persona'].includes(section.name) ? { ...section, interpolate: false } : section) }
          // Harness 0.3 persists order and tracks changes by section name.
          // Keep an empty contribution so clearing the style revokes earlier text.
          if (rendered.suffix || context.session) {
            const suffixOrder = result.sections.find(section => section.name === 'deployment:persona-suffix')?.order
            result = { ...result, sections: [...result.sections, {
              name: 'dsh-w-persona:style',
              order: Number.isFinite(suffixOrder) ? suffixOrder + 1 : 10201,
              text: rendered.suffix ? personaStyle(rendered.suffix) : '',
              interpolate: false,
            }] }
          }
          return result
        } catch (error) {
          self._injectionStatus = { state: 'error', message: String(error.message ?? error), at: new Date().toISOString() }
          throw error
        }
      })

      // Harness loop requests are immutable and reconstructable from the
      // durable session log. To keep the four preset messages hidden from that
      // log, this outer listener short-circuits into one unmarked request copy.
      // The nested copy traverses the ordinary adapter middleware once and the
      // WeakSet guard prevents recursion.
      this.ctx.on('llm/stream', (options, next) => {
        if (DIALOGUE_BYPASS.has(options) || !isAgentLoopRequest(options)) return next()
        return (async function* () {
          try {
            const key = String(options.sessionId)
            const captured = self._sessionAssemblies.get(key)
            const rendered = captured?.rendered ?? renderConfiguration(await self.getSessionConfiguration(key), {
              model: options.model, provider: options.provider, cwd: '',
            })
            const turns = rendered.turns
            const enforced = enforceRequestPersona(options.messages, rendered, captured?.originalPrefix)
            const prefix = turns.map(turn => turn.role === 'user'
              ? createUserMessage({
                content: [{ type: 'text', text: turn.text }],
                source: Number(sessionProtocol.SESSION_FORMAT_VERSION) >= 4
                  ? { kind: 'dsh-w-persona', form: 'recall' }
                  : { kind: 'plugin', plugin: 'dsh-w-persona', form: 'recall' },
              })
              : createAssistantMessage({
                content: [{ type: 'text', text: turn.text }],
                source: { provider: options.provider, model: options.model },
              }))
            const replacement = deepFreeze({
              ...options,
              messages: insertDialogueExamples(enforced.messages, prefix),
            })
            self._injectionStatus = {
              state: 'prepared', revision: rendered.revision, sessionId: key,
              provider: options.provider, model: options.model, route: enforced.route,
              matched: enforced.matched, exampleMessages: prefix.length, at: new Date().toISOString(),
            }
            if (replacement.messages === options.messages) {
              yield* next()
              return
            }
            DIALOGUE_BYPASS.add(replacement)
            yield* self.ctx.llm.stream(replacement)
          } catch (error) {
            self._injectionStatus = { state: 'error', message: String(error.message ?? error), at: new Date().toISOString() }
            throw error
          }
        })()
      }, { global: true, prepend: true })

      this.ctx.on('agent/disposed', ({ agent }) => {
        this._sessionConfigurations.delete(String(agent.id))
        this._sessionAssemblies.delete(String(agent.id))
      }, { global: true })
    }

    /** Absolute path of the active profile's user patch file (resolved from ctx.baseUrl). */
    patchPath() {
      return fileURLToPath(new URL(PATCH_FILE, this.ctx.baseUrl))
    }

    /** Profile directory (where the patch and the default-persona state file live). */
    profileDir() {
      return dirname(this.patchPath())
    }

    /** Path of the captured harness-default persona state file. */
    defaultStatePath() {
      return join(this.profileDir(), DEFAULT_STATE_FILE)
    }

    /** Path of the profile-local persona override. */
    overrideStatePath() {
      return join(this.profileDir(), OVERRIDE_STATE_FILE)
    }

    /** Path of the profile-local DeepSeek dialogue preset. */
    dialogueStatePath() {
      return join(this.profileDir(), DIALOGUE_STATE_FILE)
    }

    /** Path of the profile-local reusable persona template library. */
    templateStatePath() {
      return join(this.profileDir(), TEMPLATE_STATE_FILE)
    }

    ensureLegacyState() {
      this._legacyMigration ??= migrateLegacyPersona(this.profileDir()).catch(error => {
        this._legacyMigration = undefined
        throw error
      })
      return this._legacyMigration
    }

    /** Find the loader entry of the `system-prompt` row (any expanded id form). */
    findPromptEntry() {
      for (const entry of this.ctx.loader.entries()) {
        if (entry.options.group) continue
        if (profileEntryId(entry.id) === PROMPT_ROW_ID) return entry
      }
      return undefined
    }

    /** Current effective persona template from the current or legacy system-prompt config. */
    async readCurrentPersona() {
      const entry = this.findPromptEntry()
      return personaFromConfig(entry?.options?.config) ?? ''
    }

    /** The legacy override an older version wrote into the profile patch (null when absent). */
    async readOverrideFromPatch() {
      const data = await readPatchArray(this.patchPath())
      for (let index = data.length - 1; index >= 0; index--) {
        const row = data[index]
        if (!row || row.id !== PROMPT_ROW_ID || !row.config) continue
        const persona = personaFromConfig(row.config)
        if (persona !== undefined) return persona
      }
      return null
    }

    /** The override state file: undefined when absent, else `{ persona: string | null }`. */
    async readOverrideState() {
      await this.ensureLegacyState()
      let raw
      try {
        raw = await readFile(this.overrideStatePath(), 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') return undefined
        throw error
      }
      if (raw.trim() === '') return undefined
      const parsed = JSON.parse(raw)
      const persona = parsed && typeof parsed === 'object' ? parsed.persona : undefined
      if (persona !== null && typeof persona !== 'string') {
        throw new Error(OVERRIDE_STATE_FILE + ': persona must be a string or null')
      }
      return { persona, settings: normalizePersonaSettings(parsed.settings) }
    }

    /**
     * The saved custom persona (cached after first read). The state file wins;
     * without it, a legacy patch override is still honored.
     */
    async getCustomPersona() {
      if (this._customPersona !== undefined) return this._customPersona
      const state = await this.readOverrideState()
      this._personaSettings = normalizePersonaSettings(state?.settings)
      this._customPersona = state !== undefined ? state.persona : await this.readOverrideFromPatch()
      return this._customPersona
    }

    /** Whether an older version left its override in cordis.patch.yml (cached). */
    async hasLegacyPatchOverride() {
      if (this._legacyPatchOverride === undefined) {
        this._legacyPatchOverride = (await this.readOverrideFromPatch()) !== null
      }
      return this._legacyPatchOverride
    }

    /**
     * Text the assemble listener writes into the persona section, or null to
     * leave the Harness assembly untouched. A legacy patch row still feeds the
     * loader config, so "back to default" must rewrite it to the captured default.
     */
    async getAssemblyPersona() {
      const custom = await this.getCustomPersona()
      if (custom !== null) return custom
      return (await this.hasLegacyPatchOverride()) ? this.readDefaultPersona() : null
    }

    /** Persist the override (null when `text` is the default) and refresh the cache. */
    async writeOverrideState(text, defaultText, settings = this._personaSettings) {
      const persona = text !== defaultText ? text : null
      settings = normalizePersonaSettings(settings)
      await writeJsonAtomic(this.overrideStatePath(), { version: 2, persona, settings })
      this._customPersona = persona
      this._personaSettings = settings
    }

    /**
     * The harness-default persona. Captured once into a state file on first
     * use (before any override exists), so later saves/resets can always
     * restore the original.
     */
    async readDefaultPersona() {
      try {
        return await readFile(this.defaultStatePath(), 'utf8')
      } catch (error) {
        if (error && error.code !== 'ENOENT') throw error
        const current = await this.readCurrentPersona()
        try {
          await writeFile(this.defaultStatePath(), current, { encoding: 'utf8', flag: 'wx' })
          return current
        } catch (writeError) {
          if (!writeError || writeError.code !== 'EEXIST') throw writeError
          return readFile(this.defaultStatePath(), 'utf8')
        }
      }
    }

    async readDialoguePreset() {
      await this.ensureLegacyState()
      let raw
      try {
        raw = await readFile(this.dialogueStatePath(), 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') return defaultDialoguePreset()
        throw error
      }
      if (raw.trim() === '') return defaultDialoguePreset()
      return normalizeDialoguePreset(JSON.parse(raw))
    }

    async readTemplateLibrary() {
      await this.ensureLegacyState()
      let raw
      try {
        raw = await readFile(this.templateStatePath(), 'utf8')
      } catch (error) {
        if (error && error.code === 'ENOENT') return defaultPersonaTemplateLibrary()
        throw error
      }
      if (raw.trim() === '') return defaultPersonaTemplateLibrary()
      return normalizePersonaTemplateLibrary(JSON.parse(raw))
    }

    serializeMutation(callback) {
      const operation = this._mutationTail.then(callback)
      this._mutationTail = operation.then(() => {}, () => {})
      return operation
    }

    async getSessionConfiguration(sessionId) {
      // Never observe one half of a configuration save from an in-flight request.
      await this._mutationTail
      const persona = await this.getAssemblyPersona()
      const config = normalizeConfiguration(persona, await this.readDialoguePreset(), this._personaSettings)
      config.revision = createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 12)
      return sessionConfiguration(this._sessionConfigurations, sessionId, config)
    }

    async getState() {
      const [custom, defaultText, dialoguePreset, library] = await Promise.all([
        this.getCustomPersona(),
        this.readDefaultPersona(),
        this.readDialoguePreset(),
        this.readTemplateLibrary(),
      ])
      const current = custom ?? defaultText
      // Keep legacy invalid templates editable; validation belongs to save and dispatch.
      const configuration = { persona: await this.getAssemblyPersona(), dialoguePreset, settings: normalizePersonaSettings(this._personaSettings) }
      const currentRevision = createHash('sha256').update(JSON.stringify(configuration)).digest('hex').slice(0, 12)
      return {
        current,
        defaultText,
        dialoguePreset,
        settings: normalizePersonaSettings(this._personaSettings),
        currentRevision,
        injectionStatus: { ...this._injectionStatus, matchesCurrent: this._injectionStatus.revision === currentRevision },
        templates: library.templates,
        activeTemplateId: matchingPersonaTemplateId(library, current, dialoguePreset, this._personaSettings),
      }
    }

    validateConfiguration(text, value, settings) {
      if (typeof text !== 'string') throw new Error('persona text must be a string')
      if (Buffer.byteLength(text, 'utf8') > MAX_PERSONA_BYTES) throw new Error('persona text exceeds the 1 MB limit')
      const preset = normalizeDialoguePreset(value)
      const normalized = normalizeConfiguration(text, preset, settings)
      if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > MAX_PERSONA_BYTES + MAX_DIALOGUE_BYTES) throw new Error('persona configuration exceeds the 2 MB limit')
      if (Buffer.byteLength(JSON.stringify(preset), 'utf8') > MAX_DIALOGUE_BYTES) {
        throw new Error('dialogue preset exceeds the 1 MB limit')
      }
      return preset
    }

    async writeConfiguration(text, preset, settings) {
      const defaultText = await this.readDefaultPersona()
      const overridePath = this.overrideStatePath()
      const dialoguePath = this.dialogueStatePath()
      await withPatchLock(overridePath, async () => {
        const before = await readFile(overridePath, 'utf8').catch(error => {
          if (error && error.code === 'ENOENT') return undefined
          throw error
        })
        await this.writeOverrideState(text, defaultText, settings)
        try {
          await writeJsonAtomic(dialoguePath, preset)
        } catch (error) {
          if (before === undefined) await rm(overridePath, { force: true }).catch(() => {})
          else await writeFile(overridePath, before, 'utf8').catch(() => {})
          this._customPersona = undefined
          this._personaSettings = undefined
          throw error
        }
      })
      this._injectionStatus = { state: 'pending' }
      return { defaultText }
    }

    async save(text) {
      return this.serializeMutation(async () => {
        await this.getCustomPersona()
        this.validateConfiguration(text, await this.readDialoguePreset(), this._personaSettings)
        if (typeof text !== 'string') throw new Error('persona text must be a string')
        if (Buffer.byteLength(text, 'utf8') > MAX_PERSONA_BYTES) throw new Error('persona text exceeds the 1 MB limit')
        const defaultText = await this.readDefaultPersona()
        const path = this.overrideStatePath()
        await withPatchLock(path, () => this.writeOverrideState(text, defaultText))
        this._injectionStatus = { state: 'pending' }
        return { saved: true, current: text, defaultText, applied: false }
      })
    }

    async saveDialoguePreset(value) {
      return this.serializeMutation(async () => {
        const custom = await this.getCustomPersona()
        this.validateConfiguration(custom ?? '', value, this._personaSettings)
        const preset = normalizeDialoguePreset(value)
        if (Buffer.byteLength(JSON.stringify(preset), 'utf8') > MAX_DIALOGUE_BYTES) {
          throw new Error('dialogue preset exceeds the 1 MB limit')
        }
        const path = this.dialogueStatePath()
        await withPatchLock(path, () => writeJsonAtomic(path, preset))
        this._injectionStatus = { state: 'pending' }
        return { saved: true, dialoguePreset: preset, applied: false }
      })
    }

    async saveConfiguration(text, value, settings) {
      return this.serializeMutation(async () => {
        const preset = this.validateConfiguration(text, value, settings)
        await this.writeConfiguration(text, preset, normalizePersonaSettings(settings))
        return { saved: true, applied: false, ...(await this.getState()) }
      })
    }

    async saveTemplate(value) {
      return this.serializeMutation(async () => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('persona template input must be an object')
        const preset = this.validateConfiguration(value.persona, value.dialoguePreset, value.settings)
        const path = this.templateStatePath()
        let saved
        await withPatchLock(path, async () => {
          const current = await this.readTemplateLibrary()
          saved = savePersonaTemplate(current, { ...value, dialoguePreset: preset }, {
            id: randomUUID(),
            now: new Date().toISOString(),
          })
          const serialized = JSON.stringify(saved.library)
          if (Buffer.byteLength(serialized, 'utf8') > MAX_TEMPLATE_LIBRARY_BYTES) {
            throw new Error('persona template library exceeds the 16 MB limit')
          }
          await writeJsonAtomic(path, saved.library)
        })
        const state = await this.getState()
        return { saved: true, template: saved.template, ...state }
      })
    }

    async deleteTemplate(id) {
      return this.serializeMutation(async () => {
        const path = this.templateStatePath()
        await withPatchLock(path, async () => {
          const current = await this.readTemplateLibrary()
          await writeJsonAtomic(path, deletePersonaTemplate(current, id))
        })
        return { deleted: true, ...(await this.getState()) }
      })
    }

    async applyTemplate(id) {
      return this.serializeMutation(async () => {
        const library = await this.readTemplateLibrary()
        const template = library.templates.find(candidate => candidate.id === String(id ?? ''))
        if (!template) throw new Error(`unknown persona template: ${String(id)}`)
        const preset = this.validateConfiguration(template.persona, template.dialoguePreset, template.settings)
        await this.writeConfiguration(template.persona, preset, template.settings)
        return { applied: false, appliedTemplateId: template.id, ...(await this.getState()) }
      })
    }
  }
})()

export { PersonaManagerGateway, PersonaManagerGateway as default, updatePersonaPatch }

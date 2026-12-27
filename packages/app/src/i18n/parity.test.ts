import { describe, expect, test } from "bun:test"
import { desktopNativePluralCategories } from "./desktop-native"

const appLocales = [
  "ar",
  "br",
  "bs",
  "da",
  "de",
  "es",
  "fr",
  "ja",
  "ko",
  "no",
  "pl",
  "ru",
  "uk",
  "th",
  "tr",
  "zh",
  "zht",
  "hi",
  "nl",
  "id",
  "vi",
  "it",
  "ur",
  "pa",
  "az",
  "fi",
  "sv",
  "am",
  "bg",
  "bn",
  "ca",
  "cs",
  "dv",
  "dz",
  "el",
  "et",
  "fa",
  "fo",
  "hr",
  "hu",
  "hy",
  "is",
  "ka",
  "km",
  "lo",
  "lt",
  "lv",
  "mk",
  "mn",
  "ms",
  "my",
  "ne",
  "ro",
  "si",
  "sk",
  "sl",
  "sq",
  "sr",
  "tg",
  "tk",
  "uz",
] as const
const desktopLocales = appLocales
const appFallbackKeys = new Set([
  "prompt.slash.arguments",
  "prompt.slash.text",
  "prompt.slash.objective",
  "prompt.slash.message",
  "prompt.slash.command",
  "prompt.slash.shell",
  "prompt.slash.numbers",
  "prompt.slash.none",
  "prompt.slash.action",
  "prompt.toast.imageResizeFailed.description",
  "app.server.protocolUnavailable",
  "app.server.protocolHelp",
  "app.server.retryConnection",
  "dialog.model.favorites",
  "dialog.model.group.collapse",
  "dialog.model.group.expand",
  "dialog.model.provider.reorder",
  "dialog.model.favorite.add",
  "dialog.model.favorite.remove",
  "dialog.model.favorite.addHidden",
  "dialog.model.favorite.removeHidden",
  "command.config.reload",
  "toast.config.reloaded.title",
  "toast.config.reloadFailed.title",
  "toast.config.reloadFailed.description",
  "settings.appearance.tabPosition.title",
  "settings.appearance.tabPosition.description",
  "settings.appearance.tabPosition.option.top",
  "settings.appearance.tabPosition.option.left",
  "settings.appearance.tabContent.title",
  "settings.appearance.tabContent.description",
  "settings.appearance.tabContent.option.oneLine",
  "settings.appearance.tabContent.option.twoLine",
  "settings.appearance.tabSidebar.resize",
  "dialog.project.edit.icon.invalid",
  "dialog.project.edit.worktree.startup.error",
  "dialog.project.edit.appearance.partial",
  "transcriptSearch.title",
  "transcriptSearch.stop",
  "transcriptSearch.stopped",
  "transcriptSearch.searchAgain",
  "transcriptSearch.timeout",
  "transcriptSearch.staleCursor",
  "transcriptSearch.rejected",
  "transcriptSearch.noEligibleServers",
  "transcriptSearch.retryMetadata",
  "transcriptSearch.loadingFacets",
  "transcriptSearch.facetsUnavailable",
  "transcriptSearch.indexUnavailable",
  "transcriptSearch.retryIndex",
  "transcriptSearch.incompleteIndex",
  "transcriptSearch.noMatchesIncomplete",
  "transcriptSearch.indexing",
  "transcriptSearch.indexReady",
  "transcriptSearch.placeholder",
  "transcriptSearch.regexHelp",
  "transcriptSearch.server",
  "transcriptSearch.project",
  "transcriptSearch.model",
  "transcriptSearch.agent",
  "transcriptSearch.role",
  "transcriptSearch.content",
  "transcriptSearch.toolStatus",
  "transcriptSearch.date",
  "transcriptSearch.more",
  "transcriptSearch.provider",
  "transcriptSearch.session",
  "transcriptSearch.sessionType",
  "transcriptSearch.archive",
  "transcriptSearch.sort",
  "transcriptSearch.user",
  "transcriptSearch.assistant",
  "transcriptSearch.all",
  "transcriptSearch.unavailable",
  "transcriptSearch.caseSensitive",
  "transcriptSearch.reset",
  "transcriptSearch.unsupported",
  "transcriptSearch.invalidRegex",
  "transcriptSearch.minimumLength",
  "transcriptSearch.selectionLimit",
  "transcriptSearch.failed",
  "transcriptSearch.retry",
  "transcriptSearch.metadataFailed",
  "transcriptSearch.facetsTruncated",
  "transcriptSearch.backfill",
  "transcriptSearch.loading",
  "transcriptSearch.noResults",
  "transcriptSearch.noResultsYet",
  "transcriptSearch.truncated",
  "transcriptSearch.navigation",
  "transcriptSearch.filterOptions",
  "transcriptSearch.noFilterOptions",
  "transcriptSearch.selectedCount",
  "transcriptSearch.filters",
  "transcriptSearch.enterQuery",
  "transcriptSearch.scanLimited",
  "transcriptSearch.truncatedPage",
  "transcriptSearch.contentLimitWarning",
  "transcriptSearch.complete",
  "transcriptSearch.serverFailures",
  "transcriptSearch.excludeFailedServers",
  "transcriptSearch.partialFailure",
  "transcriptSearch.userText",
  "transcriptSearch.assistantText",
  "transcriptSearch.toolInput",
  "transcriptSearch.toolOutput",
  "transcriptSearch.errors",
  "transcriptSearch.succeeded",
  "transcriptSearch.failedStatus",
  "transcriptSearch.running",
  "transcriptSearch.interrupted",
  "transcriptSearch.last24Hours",
  "transcriptSearch.last7Days",
  "transcriptSearch.last30Days",
  "transcriptSearch.allTime",
  "transcriptSearch.customRange",
  "transcriptSearch.since",
  "transcriptSearch.until",
  "transcriptSearch.mainSession",
  "transcriptSearch.subagent",
  "transcriptSearch.toolName",
  "transcriptSearch.archivedOnly",
  "transcriptSearch.excludeArchived",
  "transcriptSearch.newest",
  "transcriptSearch.oldest",
  "transcriptSearch.sessionTitle",
  "transcriptSearch.agentValue",
  "transcriptSearch.toolValue",
  "transcriptSearch.category.text",
  "transcriptSearch.category.reasoning",
  "transcriptSearch.category.file",
  "transcriptSearch.category.tool-input",
  "transcriptSearch.category.tool-output",
  "transcriptSearch.category.tool-error",
  "transcriptSearch.category.assistant-error",
  "transcriptSearch.status.running",
  "transcriptSearch.status.completed",
  "transcriptSearch.status.error",
  "transcriptSearch.status.interrupted",
  "queue.title",
  "queue.compact",
  "queue.menu.empty",
  "queue.menu.count",
  "queue.steering",
  "queue.queued",
  "queue.empty",
  "queue.list.one",
  "queue.list.other",
  "queue.list.more",
  "queue.manage",
  "queue.invalid",
  "queue.attachmentsUnsupported",
  "queue.sessionRequired",
  "queue.pause",
  "queue.resume",
  "queue.paused",
  "queue.running",
  "queue.blocked",
  "queue.clear",
  "queue.clear.confirm",
  "queue.clear.accept",
  "queue.up",
  "queue.down",
  "queue.toQueue",
  "queue.toSteer",
  "queue.claimed",
  "queue.uncertain",
  "queue.retry",
  "queue.migrate.failed",
  "prompt.action.queue",
  "prompt.action.newline",
  "prompt.action.steer",
  "session.jumpToMessage.title",
  "session.jumpToMessage.menu",
  "session.jumpToMessage.searchPlaceholder",
  "session.jumpToMessage.invalidRegex",
  "session.jumpToMessage.regexMode",
  "session.jumpToMessage.regexHint",
  "session.jumpToMessage.keyboard.clear",
  "session.jumpToMessage.keyboard.close",
  "session.jumpToMessage.count.one",
  "session.jumpToMessage.count.other",
  "session.jumpToMessage.loadedCount.one",
  "session.jumpToMessage.loadedCount.other",
  "home.bookmarks",
  "home.bookmarks.empty",
  "home.bookmarks.empty.description",
  "session.bookmark.add",
  "session.bookmark.remove",
  // DCP uses the existing English fallback until terminology is verified for each locale.
  "context.dcp.title",
  "context.dcp.refresh",
  "context.dcp.note",
  "context.dcp.absent",
  "context.dcp.invalid",
  "context.dcp.tooLarge",
  "context.dcp.unavailable",
  "context.dcp.error",
  "context.dcp.unrecorded",
  "context.dcp.none",
  "context.dcp.empty",
  "context.dcp.activeBlocks",
  "context.dcp.historicalBlocks",
  "context.dcp.activeSummaryTokens",
  "context.dcp.historicalRemovedTokens",
  "context.dcp.prunedTools",
  "context.dcp.prunedMessages",
  "context.dcp.lastUpdated",
  "context.dcp.operations",
  "context.dcp.historyUnrecorded",
  "context.dcp.historyEmpty",
  "context.dcp.operation",
  "context.dcp.blocks",
  "context.dcp.signedSavings",
  "context.dcp.beforeAfter",
  "context.dcp.pair",
  "context.dcp.block",
  "context.dcp.status.active",
  "context.dcp.status.pruned",
  "context.dcp.status.nested",
  "context.dcp.status.superseded",
  "context.dcp.status.user-decompressed",
  "context.dcp.status.inactive",
  "context.dcp.status.unknown",
  "context.dcp.boundaries",
  "context.dcp.created",
  "context.dcp.deactivated",
  "context.dcp.duration",
  "context.dcp.compressedTokens",
  "context.dcp.summaryTokens",
  "context.dcp.directMessages",
  "context.dcp.effectiveMessages",
  "context.dcp.directTools",
  "context.dcp.effectiveTools",
  "context.dcp.included",
  "context.dcp.consumed",
  "context.dcp.parents",
  "context.dcp.replacedBy",
  "context.dcp.mode",
  "context.dcp.run",
  "context.dcp.summary",
])
const pluralCategories = new Map(
  appLocales.map(
    (locale) =>
      [
        locale,
        desktopNativePluralCategories(locale).filter((category) => category !== "one" && category !== "other"),
      ] as const,
  ),
)

const domains = [
  {
    name: "app",
    source: "./en.ts",
    target: (locale: string) => `./${locale}.ts`,
    locales: appLocales,
  },
  {
    name: "ui",
    source: "../../../ui/src/i18n/en.ts",
    target: (locale: string) => `../../../ui/src/i18n/${locale}.ts`,
    locales: appLocales,
  },
  {
    name: "desktop",
    source: "../../../desktop/src/renderer/i18n/en.ts",
    target: (locale: string) => `../../../desktop/src/renderer/i18n/${locale}.ts`,
    locales: desktopLocales,
  },
] as const

describe("i18n parity", () => {
  test("tab appearance controls and resize label are translated into Russian", async () => {
    const source = await dictionary("./en.ts")
    const target = await dictionary("./ru.ts")
    for (const key of [
      "settings.appearance.tabPosition.title",
      "settings.appearance.tabPosition.description",
      "settings.appearance.tabPosition.option.top",
      "settings.appearance.tabPosition.option.left",
      "settings.appearance.tabContent.title",
      "settings.appearance.tabContent.description",
      "settings.appearance.tabContent.option.oneLine",
      "settings.appearance.tabContent.option.twoLine",
      "settings.appearance.tabSidebar.resize",
    ]) {
      expect(source[key]).toBeString()
      expect(target[key]).toBeString()
      expect(target[key]).not.toBe(source[key])
    }
  })

  test("non-English locales have every English key and required plural variants", async () => {
    for (const domain of domains) {
      const source = await dictionary(domain.source)
      for (const locale of domain.locales) {
        const target = await dictionary(domain.target(locale))
        // Untranslated feature copy is deliberately served from the shared English base.
        const missing = Object.keys(source).filter(
          (key) =>
            !Object.hasOwn(target, key) &&
            !(
              domain.name === "app" &&
              (appFallbackKeys.has(key) ||
                key.startsWith("prompt.image.") ||
                key.startsWith("tabs.group.") ||
                key.startsWith("settings.diagnostics.") ||
                key.startsWith("workspace.new.name."))
            ),
        )
        const extra = Object.keys(target)
          .filter((key) => !Object.hasOwn(source, key))
          .sort()
        const expected = requiredPluralFamilies(domain.name, source, target)
          .flatMap((key) => (pluralCategories.get(locale) ?? []).map((category) => `${key}.${category}`))
          .sort()
        expect({ domain: domain.name, locale, missing, extra }).toEqual({
          domain: domain.name,
          locale,
          missing: [],
          extra: expected,
        })
      }
    }
  })

  test("non-English locales preserve English placeholders", async () => {
    for (const domain of domains) {
      const source = await dictionary(domain.source)
      for (const locale of domain.locales) {
        const target = await dictionary(domain.target(locale))
        const mismatched = Object.keys(source).filter(
          (key) => Object.hasOwn(target, key) && placeholders(source[key]).join() !== placeholders(target[key]).join(),
        )
        const pluralMismatched = requiredPluralFamilies(domain.name, source, target).flatMap((key) =>
          (pluralCategories.get(locale) ?? [])
            .map((category) => `${key}.${category}`)
            .filter((variant) => placeholders(source[`${key}.other`]).join() !== placeholders(target[variant]).join()),
        )
        expect({ domain: domain.name, locale, mismatched, pluralMismatched }).toEqual({
          domain: domain.name,
          locale,
          mismatched: [],
          pluralMismatched: [],
        })
      }
    }
  })

  test("non-English locales translate targeted unseen session keys", async () => {
    const source = await dictionary("./en.ts")
    for (const locale of appLocales) {
      const target = await dictionary(`./${locale}.ts`)
      for (const key of ["command.session.previous.unseen", "command.session.next.unseen"]) {
        expect(target[key]).toBeDefined()
        expect(target[key]).not.toBe(source[key])
      }
    }
  })

  test("changed-file summary keys preserve rendered English copy and localize complete phrases", async () => {
    const source = await dictionary("../../../ui/src/i18n/en.ts")
    expect(source["ui.sessionTurn.diffs.changed.one"].replace("{{count}}", "1")).toBe("1 Changed file")
    expect(source["ui.sessionTurn.diffs.changed.other"].replace("{{count}}", "2")).toBe("2 Changed files")
    expect(source["ui.sessionTurn.diffs.changed"]).toBeUndefined()

    for (const locale of appLocales) {
      const target = await dictionary(`../../../ui/src/i18n/${locale}.ts`)
      for (const key of ["ui.sessionTurn.diffs.changed.one", "ui.sessionTurn.diffs.changed.other"]) {
        expect(target[key].trim()).not.toBe("")
        expect(placeholders(target[key])).toEqual(["count"])
      }
    }
  })
})

describe("i18n plural parity", () => {
  test("locale-specific categories exist and preserve count placeholders", async () => {
    for (const domain of domains.slice(0, 2)) {
      const source = await dictionary(domain.source)
      for (const locale of domain.locales) {
        const target = await dictionary(domain.target(locale))
        const families = requiredPluralFamilies(domain.name, source, target)
        const missing = families.flatMap((key) =>
          (pluralCategories.get(locale) ?? [])
            .map((category) => `${key}.${category}`)
            .filter((variant) => !Object.hasOwn(target, variant)),
        )
        const mismatched = families.flatMap((key) =>
          (pluralCategories.get(locale) ?? [])
            .map((category) => `${key}.${category}`)
            .filter(
              (variant) =>
                Object.hasOwn(target, variant) &&
                placeholders(source[`${key}.other`]).join() !== placeholders(target[variant]).join(),
            ),
        )
        expect({ domain: domain.name, locale, missing, mismatched }).toEqual({
          domain: domain.name,
          locale,
          missing: [],
          mismatched: [],
        })
      }
    }
  })
})

async function dictionary(file: string) {
  const module: unknown = await import(file)
  if (typeof module !== "object" || module === null || !("dict" in module) || !isDictionary(module.dict)) {
    throw new Error(`Invalid translation dictionary: ${file}`)
  }
  return module.dict
}

function isDictionary(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false
  return Object.values(value).every((item) => typeof item === "string")
}

function placeholders(value: string) {
  return Array.from(value.matchAll(/{{\s*([^}]+?)\s*}}/g), (match) => match[1]).sort()
}

function requiredPluralFamilies(domain: string, source: Record<string, string>, target: Record<string, string>) {
  return pluralFamilies(source).filter((key) => {
    if (domain !== "app") return true
    if (key === "queue.list") return false
    // Entirely untranslated group labels use English plural copy; check locales that opt in.
    return !key.startsWith("tabs.group.") || Object.keys(target).some((variant) => variant.startsWith(`${key}.`))
  })
}

function pluralFamilies(dictionary: Record<string, string>) {
  return Object.keys(dictionary)
    .filter(
      (key) =>
        key.endsWith(".one") &&
        dictionary[key].includes("{{count}}") &&
        dictionary[`${key.slice(0, -4)}.other`]?.includes("{{count}}"),
    )
    .map((key) => key.slice(0, -4))
}

import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import { loadAndIntersectPolicy } from "../../src/host/policy.js"
import {
  commitRegistration,
  getRegistrationsPath,
  loadRegistrations,
  prepareRegistration,
} from "../../src/host/registrations.js"
import {
  createDemoManifest,
  makeTempSandbox,
  writePrivatePolicy,
  writeStationManifest,
} from "./helpers.mjs"

const MODULE_URL = pathToFileURL(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src/host/registrations.js"),
).href

function createFakeGitRepo(repoDir, configText, { withHead = true } = {}) {
  const gitDir = path.join(repoDir, ".git")
  fs.mkdirSync(gitDir, { recursive: true })
  if (withHead) {
    fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n", "utf8")
  }
  if (configText !== null) {
    fs.writeFileSync(path.join(gitDir, "config"), configText, "utf8")
  }
  return fs.realpathSync(repoDir)
}

function makeStandardConfig(url, extra = "") {
  return `[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n[remote "origin"]\n\turl = ${url}\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n${extra}`
}

function setupHomeHqPolicy(sb, { policyStations = [], catalog = [] } = {}) {
  const hqDir = path.join(sb.base, "hq")
  fs.mkdirSync(hqDir, { recursive: true })
  const managedRepo = path.join(sb.base, "managed-station")
  fs.mkdirSync(managedRepo, { recursive: true })

  const locations = [{ root: hqDir, stations: [] }]
  if (policyStations.length > 0) {
    for (const st of policyStations) {
      writeStationManifest(managedRepo, st.manifest, createDemoManifest(st.id, managedRepo))
    }
    locations.push({ root: managedRepo, stations: policyStations })
  }

  const rawPolicy = {
    version: 1,
    profile: "home",
    headRoot: hqDir,
    mode: "observe",
    memory: false,
    locations,
    jobs: [],
    catalog,
    jiraReadTools: [],
    slack: { enabled: false, team: null, channels: [] },
  }
  writePrivatePolicy(sb.kitchenHome, "home", rawPolicy)

  const policy = loadAndIntersectPolicy({
    options: { profile: "home" },
    locationDirectory: hqDir,
    kitchenHome: sb.kitchenHome,
  })
  assert.equal(policy.ok, true)
  return {
    hqDir: fs.realpathSync(hqDir),
    managedRepo: fs.realpathSync(managedRepo),
    policy,
    rawPolicy,
  }
}

function snapshotTree(dir) {
  const result = []
  const walk = (current) => {
    const entries = fs.readdirSync(current).sort()
    for (const name of entries) {
      const full = path.join(current, name)
      const stat = fs.lstatSync(full)
      const rel = path.relative(dir, full)
      if (stat.isDirectory()) {
        result.push(`D:${rel}`)
        walk(full)
      } else if (stat.isFile()) {
        result.push(`F:${rel}:${fs.readFileSync(full, "utf8")}`)
      }
    }
  }
  walk(dir)
  return result
}

test("registrations: add named product with apostrophe + default area, add second station to same product, idempotent, zero project/HQ/policy writes", () => {
  const sb = makeTempSandbox("escoffier-reg-")
  try {
    const { hqDir, policy } = setupHomeHqPolicy(sb)
    const repoA = createFakeGitRepo(
      path.join(sb.base, "bakers-api"),
      makeStandardConfig("https://github.com/acme-kitchen/bakers-api.git"),
    )
    const repoB = createFakeGitRepo(
      path.join(sb.base, "bakers-web"),
      makeStandardConfig("git@github.com:Acme-Kitchen/Bakers-Web.git"),
    )

    const hqBefore = snapshotTree(hqDir)
    const repoABefore = snapshotTree(repoA)
    const repoBBefore = snapshotTree(repoB)
    const policyFile = path.join(sb.kitchenHome, "escoffier", "home", "policy.json")
    const policyBefore = fs.readFileSync(policyFile, "utf8")

    // Initially empty
    assert.deepEqual(loadRegistrations({ kitchenHome: sb.kitchenHome, policy }), [])
    assert.equal(fs.existsSync(getRegistrationsPath(sb.kitchenHome)), false)

    // Prepare first product (default area = 'main', apostrophe preserved)
    const prepA = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoA,
      product: "Baker's Table",
      station: "Bakers-API",
    })
    assert.equal(prepA.alreadyRegistered, false)
    assert.match(prepA.digest, /^[0-9a-f]{64}$/)
    assert.deepEqual(prepA.entry, {
      product: "Baker's Table",
      area: "main",
      station: "bakers-api",
      root: repoA,
      forgeRepo: "acme-kitchen/bakers-api",
    })
    // prepareRegistration must not create registrations.json
    assert.equal(fs.existsSync(getRegistrationsPath(sb.kitchenHome)), false)

    // Commit first product
    const commitA = commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoA,
      product: "Baker's Table",
      station: "Bakers-API",
      digest: prepA.digest,
    })
    assert.deepEqual(commitA, {
      entry: prepA.entry,
      digest: prepA.digest,
      alreadyRegistered: false,
    })

    // Verify owner-only file permissions on registry
    const regPath = getRegistrationsPath(sb.kitchenHome)
    const regStat = fs.lstatSync(regPath)
    assert.equal(regStat.isFile(), true)
    assert.equal(regStat.isSymbolicLink(), false)
    assert.equal(regStat.mode & 0o777, 0o600)

    // Idempotent re-prepare and re-commit
    const prepAgain = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoA,
      product: "Baker's Table",
      station: "bakers-api",
      area: "main",
    })
    assert.equal(prepAgain.alreadyRegistered, true)
    assert.equal(prepAgain.digest, prepA.digest)

    const commitAgain = commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoA,
      product: "Baker's Table",
      station: "bakers-api",
      area: "main",
      digest: prepA.digest,
    })
    assert.equal(commitAgain.alreadyRegistered, true)
    assert.equal(commitAgain.digest, prepA.digest)

    // Add second station to existing product with distinct area
    const prepB = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoB,
      product: "Baker's Table",
      station: "bakers-web",
      area: "web",
    })
    assert.equal(prepB.alreadyRegistered, false)
    assert.deepEqual(prepB.entry, {
      product: "Baker's Table",
      area: "web",
      station: "bakers-web",
      root: repoB,
      forgeRepo: "acme-kitchen/bakers-web",
    })

    const commitB = commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoB,
      product: "Baker's Table",
      station: "bakers-web",
      area: "web",
      digest: prepB.digest,
    })
    assert.equal(commitB.alreadyRegistered, false)

    // Load returns both entries in order
    const loaded = loadRegistrations({ kitchenHome: sb.kitchenHome, policy })
    assert.deepEqual(loaded, [prepA.entry, prepB.entry])

    // Zero writes to HQ, project repos, or managed policy.json
    assert.deepEqual(snapshotTree(hqDir), hqBefore)
    assert.deepEqual(snapshotTree(repoA), repoABefore)
    assert.deepEqual(snapshotTree(repoB), repoBBefore)
    assert.equal(fs.readFileSync(policyFile, "utf8"), policyBefore)
  } finally {
    sb.cleanup()
  }
})

test("registrations: Home HQ only — denies Work profile and non-HQ locations", () => {
  const sb = makeTempSandbox("escoffier-reg-scope-")
  try {
    const { hqDir, managedRepo, policy } = setupHomeHqPolicy(sb, {
      policyStations: [
        {
          id: "managed",
          manifest: ".opencode/stations/managed.json",
          forgeRepo: "acme-kitchen/managed",
          jiraSite: null,
          legacy: {},
        },
      ],
    })
    const repo = createFakeGitRepo(
      path.join(sb.base, "demo-app"),
      makeStandardConfig("https://github.com/acme-kitchen/demo-app.git"),
    )

    // Commit one Home HQ registration first
    const prep = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo,
      product: "Demo App",
      station: "demo-app",
    })
    commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo,
      product: "Demo App",
      station: "demo-app",
      digest: prep.digest,
    })

    // Work profile policy
    const workPolicy = {
      ok: true,
      profile: "work",
      headRoot: hqDir,
      canonicalDir: hqDir,
      isHeadLocation: true,
      stationsById: new Map(),
      catalog: [],
    }
    assert.deepEqual(loadRegistrations({ kitchenHome: sb.kitchenHome, policy: workPolicy }), [])
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy: workPolicy,
          path: repo,
          product: "Demo App",
          station: "demo-app",
        }),
      (err) => err.code === "work_profile_denied",
    )
    assert.throws(
      () =>
        commitRegistration({
          kitchenHome: sb.kitchenHome,
          policy: workPolicy,
          path: repo,
          product: "Demo App",
          station: "demo-app",
          digest: prep.digest,
        }),
      (err) => err.code === "work_profile_denied",
    )

    // Non-HQ Home location
    const nonHqPolicy = loadAndIntersectPolicy({
      options: { profile: "home", stations: [".opencode/stations/managed.json"] },
      locationDirectory: managedRepo,
      kitchenHome: sb.kitchenHome,
    })
    assert.equal(nonHqPolicy.ok, true)
    assert.equal(nonHqPolicy.isHeadLocation, false)

    assert.deepEqual(loadRegistrations({ kitchenHome: sb.kitchenHome, policy: nonHqPolicy }), [])
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy: nonHqPolicy,
          path: repo,
          product: "Demo App",
          station: "demo-app",
        }),
      (err) => err.code === "hq_location_required",
    )
    assert.throws(
      () =>
        commitRegistration({
          kitchenHome: sb.kitchenHome,
          policy: nonHqPolicy,
          path: repo,
          product: "Demo App",
          station: "demo-app",
          digest: prep.digest,
        }),
      (err) => err.code === "hq_location_required",
    )
  } finally {
    sb.cleanup()
  }
})

test("registrations: safe .git/config parsing without hooks/network/secrets", () => {
  const sb = makeTempSandbox("escoffier-reg-gitcfg-")
  try {
    const { policy } = setupHomeHqPolicy(sb)
    const canaryFile = path.join(sb.base, "hook-executed-canary")

    // 1. Dangerous hooks/fsmonitor/include are ignored and never executed
    const safeRepo = createFakeGitRepo(
      path.join(sb.base, "ssh-repo"),
      `[core]\r\n\tbare = false\r\n\tfsmonitor = /bin/sh -c "touch ${canaryFile}"\r\n\thooksPath = .githooks\r\n[include]\r\n\tpath = /nonexistent/secret-config\r\n[alias]\r\n\tco = !sh -c "touch ${canaryFile}"\r\n[remote "origin"]\r\n\turl = "ssh://git@github.com:22/acme-org/pantry_svc.git" # inline comment\r\n`,
    )
    const prep = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: safeRepo,
      product: "Chef’s Pantry",
      station: "pantry_svc",
    })
    assert.equal(prep.entry.forgeRepo, "acme-org/pantry_svc")
    assert.equal(prep.entry.product, "Chef’s Pantry")
    assert.equal(fs.existsSync(canaryFile), false)

    // 2. Embedded credentials rejected without leaking secret in error message
    const secretToken = "ghp_synthetic_do_not_leak_987654321"
    const credRepo = createFakeGitRepo(
      path.join(sb.base, "cred-repo"),
      makeStandardConfig(`https://${secretToken}@github.com/acme-org/secret-app.git`),
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: credRepo,
          product: "Secret App",
          station: "secret-app",
        }),
      (err) => {
        assert.equal(err.code, "remote_url_contains_credentials")
        assert.equal(err.message.includes(secretToken), false)
        assert.equal(String(err.stack).includes(secretToken), false)
        return true
      },
    )

    // 3. Non-GitHub remote rejected
    const gitlabRepo = createFakeGitRepo(
      path.join(sb.base, "gitlab-repo"),
      makeStandardConfig("https://gitlab.com/acme-org/other-app.git"),
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: gitlabRepo,
          product: "Other App",
          station: "other-app",
        }),
      (err) => err.code === "non_github_remote",
    )

    // 4. Bare repo rejected
    const bareRepo = createFakeGitRepo(
      path.join(sb.base, "bare-repo"),
      `[core]\n\tbare = true\n[remote "origin"]\n\turl = https://github.com/acme-org/bare-app.git\n`,
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: bareRepo,
          product: "Bare App",
          station: "bare-app",
        }),
      (err) => err.code === "bare_git_repository",
    )

    // 5. Invalid GitHub owner/repo path rejected
    const badPathRepo = createFakeGitRepo(
      path.join(sb.base, "bad-url-repo"),
      makeStandardConfig("https://github.com/acme-org/app/extra"),
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: badPathRepo,
          product: "Bad URL App",
          station: "bad-url-app",
        }),
      (err) => err.code === "invalid_github_remote",
    )

    // 6. Ambiguous multi-remote without origin rejected
    const multiRemoteRepo = createFakeGitRepo(
      path.join(sb.base, "multi-remote"),
      `[core]\n\tbare = false\n[remote "a"]\n\turl = https://github.com/acme-org/a.git\n[remote "b"]\n\turl = https://github.com/acme-org/b.git\n`,
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: multiRemoteRepo,
          product: "Multi",
          station: "multi",
        }),
      (err) => err.code === "missing_github_remote",
    )
  } finally {
    sb.cleanup()
  }
})

test("registrations: rejects symlinks, non-repos, worktree .git files, and path overlaps", () => {
  const sb = makeTempSandbox("escoffier-reg-paths-")
  try {
    const { hqDir, managedRepo, policy } = setupHomeHqPolicy(sb, {
      policyStations: [
        {
          id: "managed",
          manifest: ".opencode/stations/managed.json",
          forgeRepo: "acme-kitchen/managed",
          jiraSite: null,
          legacy: {},
        },
      ],
    })

    const realRepo = createFakeGitRepo(
      path.join(sb.base, "real-repo"),
      makeStandardConfig("https://github.com/acme-kitchen/real-repo.git"),
    )

    // Symlinked repo directory
    const linkRepo = path.join(sb.base, "link-repo")
    fs.symlinkSync(realRepo, linkRepo)
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: linkRepo,
          product: "Link Repo",
          station: "link-repo",
        }),
      (err) => err.code === "repo_symlink_denied",
    )

    // Symlinked .git/config inside repo
    const symCfgRepo = createFakeGitRepo(path.join(sb.base, "sym-cfg"), null)
    const externalCfg = path.join(sb.base, "external-config")
    fs.writeFileSync(externalCfg, makeStandardConfig("https://github.com/acme-kitchen/sym-cfg.git"), "utf8")
    fs.symlinkSync(externalCfg, path.join(symCfgRepo, ".git", "config"))
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: symCfgRepo,
          product: "Sym Cfg",
          station: "sym-cfg",
        }),
      (err) => err.code === "repo_symlink_denied",
    )

    // Non-repo directory
    const nonRepo = path.join(sb.base, "plain-dir")
    fs.mkdirSync(nonRepo, { recursive: true })
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: nonRepo,
          product: "Plain",
          station: "plain",
        }),
      (err) => err.code === "not_a_git_repository",
    )

    // Linked worktree (.git is a file, not a directory)
    const worktreeRepo = path.join(sb.base, "linked-worktree")
    fs.mkdirSync(worktreeRepo, { recursive: true })
    fs.writeFileSync(path.join(worktreeRepo, ".git"), `gitdir: ${path.join(realRepo, ".git")}\n`, "utf8")
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: worktreeRepo,
          product: "Worktree",
          station: "worktree",
        }),
      (err) => err.code === "not_a_git_repository",
    )

    // Overlap with HQ checkout (nested inside HQ)
    const insideHq = createFakeGitRepo(
      path.join(hqDir, "nested-in-hq"),
      makeStandardConfig("https://github.com/acme-kitchen/nested-hq.git"),
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: insideHq,
          product: "Nested HQ",
          station: "nested-hq",
        }),
      (err) => err.code === "repo_overlaps_head_root",
    )

    // Overlap with policy-managed station location
    const insideManaged = createFakeGitRepo(
      path.join(managedRepo, "sub-repo"),
      makeStandardConfig("https://github.com/acme-kitchen/sub-managed.git"),
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: insideManaged,
          product: "Sub Managed",
          station: "sub-managed",
        }),
      (err) => err.code === "repo_overlaps_policy_location",
    )

    // Commit realRepo, then reject nested child repo inside realRepo
    const prep = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: realRepo,
      product: "Real Repo",
      station: "real-repo",
    })
    commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: realRepo,
      product: "Real Repo",
      station: "real-repo",
      digest: prep.digest,
    })

    const nestedInReg = createFakeGitRepo(
      path.join(realRepo, "packages", "nested"),
      makeStandardConfig("https://github.com/acme-kitchen/nested-reg.git"),
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: nestedInReg,
          product: "Nested Reg",
          station: "nested-reg",
        }),
      (err) => err.code === "repo_overlaps_registration",
    )
  } finally {
    sb.cleanup()
  }
})

test("registrations: rejects duplicates/conflicts against policy and registry, and invalid inputs", () => {
  const sb = makeTempSandbox("escoffier-reg-conflicts-")
  try {
    const { policy } = setupHomeHqPolicy(sb, {
      policyStations: [
        {
          id: "managed-api",
          manifest: ".opencode/stations/managed-api.json",
          forgeRepo: "acme-kitchen/managed-api",
          jiraSite: null,
          legacy: {},
        },
      ],
      catalog: [
        {
          product: "Managed Suite",
          area: "api",
          station: "managed-api",
          requires: [],
        },
      ],
    })

    const repo1 = createFakeGitRepo(
      path.join(sb.base, "repo-one"),
      makeStandardConfig("https://github.com/acme-kitchen/repo-one.git"),
    )
    const repo2 = createFakeGitRepo(
      path.join(sb.base, "repo-two"),
      makeStandardConfig("https://github.com/acme-kitchen/repo-two.git"),
    )
    const repoDupForge = createFakeGitRepo(
      path.join(sb.base, "repo-dup-forge"),
      makeStandardConfig("https://github.com/acme-kitchen/managed-api.git"),
    )

    // Policy station ID conflict
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo1,
          product: "New Product",
          station: "Managed-API",
        }),
      (err) => err.code === "station_conflicts_with_policy",
    )

    // Policy catalog (product, area) conflict
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo1,
          product: "Managed Suite",
          station: "suite-extra",
          area: "api",
        }),
      (err) => err.code === "product_area_conflicts_with_policy",
    )

    // Policy forgeRepo conflict
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repoDupForge,
          product: "Clone App",
          station: "clone-app",
        }),
      (err) => err.code === "forge_repo_conflicts_with_policy",
    )

    // Adding a NEW area to a policy-known product is allowed
    const prepSuiteWeb = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo1,
      product: "Managed Suite",
      station: "suite-web",
      area: "web",
    })
    commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo1,
      product: "Managed Suite",
      station: "suite-web",
      area: "web",
      digest: prepSuiteWeb.digest,
    })

    // Registry duplicate station
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo2,
          product: "Other Product",
          station: "suite-web",
        }),
      (err) => err.code === "duplicate_station",
    )

    // Registry duplicate (product, area)
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo2,
          product: "Managed Suite",
          station: "suite-web-2",
          area: "web",
        }),
      (err) => err.code === "duplicate_product_area",
    )

    // Registry duplicate root with different metadata
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo1,
          product: "Different Product",
          station: "different-station",
        }),
      (err) => err.code === "duplicate_registration_root",
    )

    // Invalid inputs
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo2,
          product: "Bad\nName",
          station: "valid-station",
        }),
      (err) => err.code === "invalid_product",
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo2,
          product: "Valid Product",
          station: "../escape",
        }),
      (err) => err.code === "invalid_station",
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo2,
          product: "Valid Product",
          station: "valid-station",
          area: "",
        }),
      (err) => err.code === "invalid_area",
    )
  } finally {
    sb.cleanup()
  }
})

test("registrations: derives safe lowercase station slug from product when omitted, supports override, rejects conflicts safely", () => {
  const sb = makeTempSandbox("escoffier-reg-derive-")
  try {
    const { policy } = setupHomeHqPolicy(sb, {
      policyStations: [
        {
          id: "harbor-app",
          manifest: ".opencode/stations/harbor-app.json",
          forgeRepo: "acme-kitchen/harbor-app",
          jiraSite: null,
          legacy: {},
        },
      ],
    })

    const repoSailors = createFakeGitRepo(
      path.join(sb.base, "sailors-path"),
      makeStandardConfig("https://github.com/acme-kitchen/sailors-path.git"),
    )
    const repoDupSlug = createFakeGitRepo(
      path.join(sb.base, "sailors-path-alt"),
      makeStandardConfig("https://github.com/acme-kitchen/sailors-path-alt.git"),
    )
    const repoPolicyClash = createFakeGitRepo(
      path.join(sb.base, "harbor-clash"),
      makeStandardConfig("https://github.com/acme-kitchen/harbor-clash.git"),
    )
    const repoCurly = createFakeGitRepo(
      path.join(sb.base, "chefs-pantry"),
      makeStandardConfig("https://github.com/acme-kitchen/chefs-pantry.git"),
    )
    const repoAccent = createFakeGitRepo(
      path.join(sb.base, "cafe-grill"),
      makeStandardConfig("https://github.com/acme-kitchen/cafe-grill.git"),
    )

    // 1. Default derivation removes ASCII apostrophes first: Sailor's Path -> sailors-path
    const prepSailors = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoSailors,
      product: "Sailor's Path",
    })
    assert.equal(prepSailors.alreadyRegistered, false)
    assert.deepEqual(prepSailors.entry, {
      product: "Sailor's Path",
      area: "main",
      station: "sailors-path",
      root: repoSailors,
      forgeRepo: "acme-kitchen/sailors-path",
    })
    assert.equal(fs.existsSync(getRegistrationsPath(sb.kitchenHome)), false)

    const commitSailors = commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoSailors,
      product: "Sailor's Path",
      digest: prepSailors.digest,
    })
    assert.deepEqual(commitSailors, {
      entry: prepSailors.entry,
      digest: prepSailors.digest,
      alreadyRegistered: false,
    })

    // 2. Idempotent repeat without station/area and with explicit matching station/area
    const repeatOmitted = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoSailors,
      product: "Sailor's Path",
    })
    assert.equal(repeatOmitted.alreadyRegistered, true)
    assert.equal(repeatOmitted.digest, prepSailors.digest)

    const repeatExplicit = commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoSailors,
      product: "Sailor's Path",
      station: "sailors-path",
      area: "main",
      digest: prepSailors.digest,
    })
    assert.equal(repeatExplicit.alreadyRegistered, true)
    assert.equal(repeatExplicit.digest, prepSailors.digest)

    // 3. Derived slug removes curly apostrophes and normalizes diacritics/punctuation
    const prepCurly = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoCurly,
      product: "Chef’s Pantry",
    })
    assert.equal(prepCurly.entry.station, "chefs-pantry")
    assert.equal(prepCurly.entry.area, "main")

    const prepAccent = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoAccent,
      product: "Café & Grill v2.0!",
    })
    assert.equal(prepAccent.entry.station, "cafe-grill-v2-0")
    assert.equal(prepAccent.entry.area, "main")

    // 4. Derived slug conflicts fail safely without auto-suffixing or mutating registry
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repoDupSlug,
          product: "Sailors Path",
        }),
      (err) => err.code === "duplicate_station",
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repoDupSlug,
          product: "Sailor's Path",
        }),
      (err) => err.code === "duplicate_station",
    )
    assert.throws(
      () =>
        prepareRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repoPolicyClash,
          product: "Harbor App",
        }),
      (err) => err.code === "station_conflicts_with_policy",
    )

    // 5. Explicit station override resolves derived slug conflict cleanly
    const prepOverride = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoDupSlug,
      product: "Sailors Path",
      station: "Sailors_Alt-1",
    })
    assert.equal(prepOverride.entry.station, "sailors_alt-1")
    commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repoDupSlug,
      product: "Sailors Path",
      station: "Sailors_Alt-1",
      digest: prepOverride.digest,
    })

    // 6. Explicit empty/null station and non-alphanumeric product still fail closed
    for (const badStation of ["", "   ", null]) {
      assert.throws(
        () =>
          prepareRegistration({
            kitchenHome: sb.kitchenHome,
            policy,
            path: repoPolicyClash,
            product: "Valid Name",
            station: badStation,
          }),
        (err) => err.code === "invalid_station",
      )
    }
    for (const badProduct of ["'''", "!!!"]) {
      assert.throws(
        () =>
          prepareRegistration({
            kitchenHome: sb.kitchenHome,
            policy,
            path: repoPolicyClash,
            product: badProduct,
          }),
        (err) => err.code === "invalid_station",
      )
    }

    // 7. Persisted entry with missing station is still rejected as corrupt
    const regPath = getRegistrationsPath(sb.kitchenHome)
    const doc = JSON.parse(fs.readFileSync(regPath, "utf8"))
    const saved = doc.entries.map((e) => ({ ...e }))
    delete doc.entries[0].station
    fs.writeFileSync(regPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 })
    assert.throws(
      () => loadRegistrations({ kitchenHome: sb.kitchenHome, policy }),
      (err) => err.code === "corrupt_registry",
    )
    doc.entries = saved
    fs.writeFileSync(regPath, JSON.stringify(doc, null, 2) + "\n", { mode: 0o600 })
    assert.equal(loadRegistrations({ kitchenHome: sb.kitchenHome, policy }).length, 2)
  } finally {
    sb.cleanup()
  }
})

test("registrations: commitRegistration revalidates digest and rejects tampered state without writing", () => {
  const sb = makeTempSandbox("escoffier-reg-digest-")
  try {
    const { policy } = setupHomeHqPolicy(sb)
    const repo = createFakeGitRepo(
      path.join(sb.base, "digest-repo"),
      makeStandardConfig("https://github.com/acme-kitchen/digest-repo.git"),
    )

    const prep = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo,
      product: "Digest App",
      station: "digest-app",
    })

    // Missing / malformed digest
    assert.throws(
      () =>
        commitRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo,
          product: "Digest App",
          station: "digest-app",
          digest: "not-a-digest",
        }),
      (err) => err.code === "invalid_registration_digest",
    )

    // Wrong 64-hex digest
    assert.throws(
      () =>
        commitRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo,
          product: "Digest App",
          station: "digest-app",
          digest: "0".repeat(64),
        }),
      (err) => err.code === "registration_digest_mismatch",
    )

    // Mutate .git/config remote after prepare -> digest mismatch
    fs.writeFileSync(
      path.join(repo, ".git", "config"),
      makeStandardConfig("https://github.com/acme-kitchen/other-repo.git"),
      "utf8",
    )
    assert.throws(
      () =>
        commitRegistration({
          kitchenHome: sb.kitchenHome,
          policy,
          path: repo,
          product: "Digest App",
          station: "digest-app",
          digest: prep.digest,
        }),
      (err) => err.code === "registration_digest_mismatch",
    )

    // Still zero registry file written
    assert.equal(fs.existsSync(getRegistrationsPath(sb.kitchenHome)), false)
  } finally {
    sb.cleanup()
  }
})

test("registrations: enforces owner-only permissions, headRoot binding, and tamper rejection", () => {
  const sb = makeTempSandbox("escoffier-reg-security-")
  try {
    const { policy } = setupHomeHqPolicy(sb)
    const repo = createFakeGitRepo(
      path.join(sb.base, "sec-repo"),
      makeStandardConfig("https://github.com/acme-kitchen/sec-repo.git"),
    )

    const prep = prepareRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo,
      product: "Sec App",
      station: "sec-app",
    })
    commitRegistration({
      kitchenHome: sb.kitchenHome,
      policy,
      path: repo,
      product: "Sec App",
      station: "sec-app",
      digest: prep.digest,
    })

    const regPath = getRegistrationsPath(sb.kitchenHome)

    // 1. Insecure file permissions (0644) -> reject
    fs.chmodSync(regPath, 0o644)
    assert.throws(
      () => loadRegistrations({ kitchenHome: sb.kitchenHome, policy }),
      (err) => err.code === "insecure_registry_permissions",
    )
    fs.chmodSync(regPath, 0o600)

    // 2. Hardlinked registry file (nlink > 1) -> reject
    const hardlinkPath = path.join(sb.base, "reg-hardlink.json")
    fs.linkSync(regPath, hardlinkPath)
    assert.throws(
      () => loadRegistrations({ kitchenHome: sb.kitchenHome, policy }),
      (err) => err.code === "unsafe_registry_path",
    )
    fs.unlinkSync(hardlinkPath)

    // 3. Different headRoot binding -> reject
    const otherHq = path.join(sb.base, "other-hq")
    fs.mkdirSync(otherHq, { recursive: true })
    const otherPolicy = { ...policy, headRoot: fs.realpathSync(otherHq), canonicalDir: fs.realpathSync(otherHq) }
    assert.throws(
      () => loadRegistrations({ kitchenHome: sb.kitchenHome, policy: otherPolicy }),
      (err) => err.code === "registry_binding_mismatch",
    )

    // 4. Symlinked registry file -> reject
    const extTarget = path.join(sb.base, "ext-reg.json")
    fs.copyFileSync(regPath, extTarget)
    fs.chmodSync(extTarget, 0o600)
    fs.unlinkSync(regPath)
    fs.symlinkSync(extTarget, regPath)
    assert.throws(
      () => loadRegistrations({ kitchenHome: sb.kitchenHome, policy }),
      (err) => err.code === "unsafe_registry_path",
    )
  } finally {
    sb.cleanup()
  }
})

test("registrations: concurrent multi-process commits are atomic with zero lost updates", async () => {
  const sb = makeTempSandbox("escoffier-reg-concurrent-")
  try {
    const { hqDir, policy } = setupHomeHqPolicy(sb)
    const count = 6
    const repos = []
    for (let i = 0; i < count; i += 1) {
      const repoDir = createFakeGitRepo(
        path.join(sb.base, `worker-repo-${i}`),
        makeStandardConfig(`https://github.com/acme-kitchen/worker-repo-${i}.git`),
      )
      repos.push({
        path: repoDir,
        product: `Worker's App ${i}`,
        station: `worker-app-${i}`,
        area: "main",
      })
    }

    const workerScript = `
      import { prepareRegistration, commitRegistration } from ${JSON.stringify(MODULE_URL)};
      const payload = JSON.parse(process.argv[1]);
      const policy = {
        ok: true,
        profile: "home",
        headRoot: payload.headRoot,
        canonicalDir: payload.headRoot,
        isHeadLocation: true,
        stationsById: new Map(),
        catalog: [],
      };
      const prepared = prepareRegistration({
        kitchenHome: payload.kitchenHome,
        policy,
        path: payload.repo.path,
        product: payload.repo.product,
        station: payload.repo.station,
        area: payload.repo.area,
      });
      const committed = commitRegistration({
        kitchenHome: payload.kitchenHome,
        policy,
        path: payload.repo.path,
        product: payload.repo.product,
        station: payload.repo.station,
        area: payload.repo.area,
        digest: prepared.digest,
      });
      process.stdout.write(JSON.stringify(committed));
    `

    const runWorker = (repo) =>
      new Promise((resolve, reject) => {
        const child = spawn(
          process.execPath,
          [
            "--input-type=module",
            "-e",
            workerScript,
            JSON.stringify({ kitchenHome: sb.kitchenHome, headRoot: hqDir, repo }),
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        )
        let stdout = ""
        let stderr = ""
        child.stdout.on("data", (d) => {
          stdout += d.toString()
        })
        child.stderr.on("data", (d) => {
          stderr += d.toString()
        })
        child.on("error", reject)
        child.on("close", (code) => {
          if (code !== 0) {
            reject(new Error(`Worker exited ${code}: ${stderr}`))
            return
          }
          resolve(JSON.parse(stdout))
        })
      })

    const results = await Promise.all(repos.map((r) => runWorker(r)))
    assert.equal(results.length, count)
    for (const res of results) {
      assert.equal(res.alreadyRegistered, false)
    }

    const loaded = loadRegistrations({ kitchenHome: sb.kitchenHome, policy })
    assert.equal(loaded.length, count)
    const stations = loaded.map((e) => e.station).sort()
    assert.deepEqual(
      stations,
      repos.map((r) => r.station).sort(),
    )

    const regStat = fs.lstatSync(getRegistrationsPath(sb.kitchenHome))
    assert.equal(regStat.mode & 0o777, 0o600)
  } finally {
    sb.cleanup()
  }
})

# Install Narada Pi 1.11.0-narada.5

If you use standard Pi 1.12.0 and only need to update the extensions, go to [Update extensions only](#update-extensions-only). Do not run the Narada Pi installer.

For the bundled Narada Pi installation, run the commands from the directory that contains this file. No Narada or Marici checkout is necessary.

## 1. Check the machine

Use Bash (Git Bash on Windows), Node.js 24, npm and internet access to GitHub and the npm registry. Extract the archive into an empty directory before you start.

```bash
node --version
npm --version
for tool in curl tar sha256sum patch; do command -v "$tool" || exit 1; done
```

Use GNU patch. If a tool is missing, report it before you change the machine. Do not replace the existing `pi` command, change the user's Pi settings, or copy credentials or session files.

## 2. Install and verify

```bash
bash distribution/narada-pi install
```

The installer checks the Pi source archive, applies four patches, installs the locked dependencies and tests the new release. Check for `Loaded 16 Narada extensions.`, five passing SDK tests, two passing display tests and a `Selected` line. If installation fails, stop and report the error. Do not bypass the checks.

```bash
launcher="${NARADA_PI_HOME:-$HOME/.narada-pi}/bin/narada-pi"
"$launcher" releases
"$launcher" --version
```

The selected release name starts with `1.11.0-narada.5-`. The Pi CLI reports the base version `1.11.0`. Both are correct. Report the selected release, launcher path and test results to the operator.

## 3. Start Pi

Give the operator this command for the default installation:

```bash
"$HOME/.narada-pi/bin/narada-pi"
```

The launcher loads the 16 bundled extensions. Do not run `pi install` separately. Do not install `narada-mcp`, `compaction-stats`, `coach-contract` or `rzk-lsp`. If login is necessary, let the operator use `/login`.

## Update or roll back bundled Narada Pi

To update, run the installer from the new archive. To roll back, use `"$launcher" releases` and then `"$launcher" use RELEASE_NAME` with the previous verified release name. Restart Narada Pi. The original `pi` command remains available.

## Update extensions only

Use this procedure with standard Pi 1.12.0, not the `narada-pi` launcher. It keeps the installed Pi version and the existing package registration. You do not need to edit Pi settings.

1. Wait for all requests, repeat cycles and compaction operations to finish. In a terminal, go to the project where you use Pi. Check the version and the registered package source:

   ```bash
   pi --version
   pi list
   ```

2. Find the Narada extensions in the list. If the package is not listed or the source specifies a fixed version, tag or commit, stop. Check the installation method with the operator. Otherwise, use **one** of these procedures:

   - **Local path in a Narada Git checkout** (for example, `.../narada/packages/agent-pi-extensions`): Go to the listed directory. Check the branch and local changes:

     ```bash
     git status --short --branch
     ```

     Continue only if the branch is `main`, its upstream is `origin/main`, and there are no local changes. Run:

     ```bash
     git pull --ff-only
     ```

     This updates the entire checkout. If the check or the pull fails, stop. Do not discard local changes.

   - **Local path to an extracted archive**: Extract the new archive into an empty directory. Keep a backup of the old package outside the registered directory. Replace the package at the same path. Keep `package.json`, `extensions/` and `communication/` together. Do not copy only the TypeScript files. The diagnostic worker also needs `extensions/participant-diagnostics.cjs`.

   - **Pi-managed Git or npm source**: Replace `SOURCE` with the exact source from `pi list`:

     ```bash
     pi update 'SOURCE'
     ```

3. In each idle Pi session, enter `/reload`. Check for extension load errors. Enter `/participants status` and `/diagnostics` to check that Pi recognizes both commands. Run `pi --version` again in the terminal. It must still report `1.12.0`.

Do not run `pi install` again. `pi update` without a source updates Pi itself. `pi update --extensions` updates all managed packages, not only the Narada extensions.

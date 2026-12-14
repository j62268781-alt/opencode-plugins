import assert from "node:assert/strict"
import test from "node:test"
import { isRoutineCommand } from "../dist-test/core/routine.js"

test("routine test and build commands are recognised", () => {
  for (const command of [
    "npm test",
    "npm test -- --watch",
    "npm run build",
    "npm run lint -- --fix",
    "pnpm run typecheck",
    "yarn test",
    "bun run check",
    "pytest",
    "pytest -q tests/",
    "python -m pytest",
    "python3 -m pytest -x",
    "cargo test",
    "cargo build --release",
    "go test ./...",
    "tsc --noEmit",
    "npx tsc",
    // A check grouped under a suffix is still the same check.
    "npm run build:gui",
    "npm run build:server",
    "npm run verify",
    "pnpm run test:unit",
    // A discarded stream does not change what runs.
    "npm run typecheck 2>&1",
    "npm run verify 2>/dev/null",
    "npm run build:gui 2>$null",
    // A versioned SDK path still runs the same tool.
    "/Users/joeson/Documents/flutter_3.38/bin/flutter test test/a_test.dart 2>&1",
    "flutter analyze",
    "/opt/flutter/bin/dart analyze lib",
    // Formatting the workspace is a routine rewrite, bounded like any other write.
    "dart format lib test",
    // A build tool that only compiles and checks the project.
    "mvn test",
    "mvn -o -q -DskipTests -pl xk-order-core -am compile",
    'mvn -B -s ~/.m2/settings.xml -DskipTests -Dmaven.test.skip=true -pl core -am compile 2>&1',
    'mvn -o -B -DskipTests compile > /tmp/xkb_build.log 2>&1',
    // The environment and the redirect do not change which program runs.
    'JAVA_HOME=/Library/Java/JavaVirtualMachines/zulu-8.jdk/Contents/Home mvn -o -B compile',
    'MAVEN_OPTS="-Xss4m" JAVA_HOME=/Library/Java/zulu-8 mvn -q -B compile',
    'MAVEN_OPTS="-Xss32m -Xmx2g" JAVA_HOME=/Library/Java/zulu-8 "/Applications/IntelliJ IDEA.app/Contents/plugins/maven/lib/maven3/bin/mvn" -o -llr -B -pl core -DskipTests compile',
    "FOO=bar npm test",
    "npx vitest run src/views/sign",
    "npx -y eslint src/views/sign --max-warnings 0",
    "npx eslint src/views/sign --max-warnings 0",
    "npx jest --ci",
  ]) {
    assert.equal(isRoutineCommand(command), true, command)
  }
})

test("arbitrary scripts and shell syntax are not routine", () => {
  for (const command of [
    "npm run deploy",
    "npm run clean",
    "npm run build:deploy",
    "npm run test:publish",
    "npm run",
    "npm publish",
    "npm install",
    "bun run start",
    "node app.js",
    "python app.py",
    "bash deploy.sh",
    "./scripts/build.sh",
    "make test",
    "npm test; rm -rf /",
    "npm test && npm run deploy",
    "rm -rf node_modules",
    "flutter test; rm -rf /",
    // Publishing a Maven build is not a local check.
    "mvn deploy",
    "mvn release:prepare",
    "mvn clean",
    "mvn dependency:get -Dartifact=com.tcl:pv-order-client:1.0.0",
    "mvn -B -s ~/.m2/settings.xml deploy",
    // An assignment with an expansion hides the program.
    "JAVA_HOME=$JAVA_HOME mvn test",
    "FOO=bar node app.js",
  ]) {
    assert.equal(isRoutineCommand(command), false, command)
  }
})

test("autoMode.routine widens or replaces a tool's patterns", () => {
  // The common tools are built in; a project adds its own through OpenCode's
  // permission rules, which the auto gate honours as a concrete allow.
  assert.equal(isRoutineCommand("make test"), false)
  assert.equal(isRoutineCommand("npm run dev"), false)
})

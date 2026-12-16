#!/bin/bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MOBILE_DIR="$REPO_ROOT/apps/mobile"
IOS_DIR="$MOBILE_DIR/ios"
TEAM_ID="534334XM9P"
BUNDLE_ID="com.kixpanganiban.kcode"
ASC_AUTH_MODE="${ASC_AUTH_MODE:-api-key}"
ASC_KEY_ID="${ASC_KEY_ID:-9KJZ5D6494}"
ASC_ISSUER_FILE="$HOME/.appstoreconnect/issuer_id"

export APP_VARIANT=production
export KCODE_IOS_PERSONAL_TEAM=1
export KCODE_IOS_PERSONAL_TEAM_BUNDLE_ID="$BUNDLE_ID"
export EXPO_NO_GIT_STATUS=1

UPLOAD=0
UPLOAD_ARCHIVE=""
EXPORT_DIR=""

usage() {
  cat <<'EOF'
Usage:
  scripts/kcode-release-ios-testflight.sh [--upload]
  scripts/kcode-release-ios-testflight.sh --upload-archive <path>

  --upload                  upload the newly built and verified archive
  --upload-archive <path>   verify and upload an existing KCode.xcarchive

Environment:
  ASC_AUTH_MODE             App Store Connect auth mode: api-key (default) or xcode
                            xcode uses the signed-in Xcode account and ignores
                            ASC_KEY_ID, ASC_ISSUER_ID, and issuer/key files
  ASC_KEY_ID                App Store Connect key id for api-key mode, 10 uppercase alphanumeric characters (default: 9KJZ5D6494)
  ASC_ISSUER_ID             App Store Connect issuer id for api-key mode (falls back to ~/.appstoreconnect/issuer_id)
EOF
}

fail() {
  echo "error: $*" >&2
  exit 1
}

case "$ASC_AUTH_MODE" in
  api-key|xcode) ;;
  *) fail "ASC_AUTH_MODE must be api-key or xcode" ;;
esac

if [[ "$ASC_AUTH_MODE" == "api-key" ]]; then
  [[ "$ASC_KEY_ID" =~ ^[A-Z0-9]{10}$ ]] || fail "ASC_KEY_ID must be 10 uppercase alphanumeric characters"
fi
ASC_KEY_PATH="$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8"

cleanup() {
  if [[ -n "$EXPORT_DIR" && -d "$EXPORT_DIR" ]]; then
    rm -rf -- "$EXPORT_DIR"
  fi
}
trap cleanup EXIT

while [[ $# -gt 0 ]]; do
  case "$1" in
    --upload)
      UPLOAD=1
      shift
      ;;
    --upload-archive)
      [[ $# -ge 2 ]] || fail "--upload-archive requires an archive path"
      UPLOAD_ARCHIVE="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      usage >&2
      fail "unknown argument: $1"
      ;;
  esac
done

if [[ -n "$UPLOAD_ARCHIVE" && "$UPLOAD" == "1" ]]; then
  fail "use either --upload or --upload-archive, not both"
fi

ISSUER_ID=""
resolve_issuer() {
  if [[ -n "${ASC_ISSUER_ID:-}" ]]; then
    ISSUER_ID="$(printf '%s' "$ASC_ISSUER_ID" | tr -d '[:space:]')"
  elif [[ -f "$ASC_ISSUER_FILE" ]]; then
    ISSUER_ID="$(tr -d '[:space:]' < "$ASC_ISSUER_FILE")"
  fi
}

require_asc_key() {
  [[ -f "$ASC_KEY_PATH" ]] || fail "missing App Store Connect key AuthKey_${ASC_KEY_ID}.p8"
  local mode
  mode="$(stat -f '%Lp' "$ASC_KEY_PATH")" || fail "cannot stat App Store Connect key AuthKey_${ASC_KEY_ID}.p8"
  [[ "$mode" == "600" ]] || fail "App Store Connect key AuthKey_${ASC_KEY_ID}.p8 must have mode 0600, found $mode"
}

set_plist_string() {
  local plist="$1" key="$2" value="$3"
  if /usr/libexec/PlistBuddy -c "Print :$key" "$plist" >/dev/null 2>&1; then
    /usr/libexec/PlistBuddy -c "Set :$key $value" "$plist" >/dev/null
  else
    /usr/libexec/PlistBuddy -c "Add :$key string $value" "$plist" >/dev/null
  fi
}

verify_archive() {
  local archive="$1" expected_version="$2" expected_build="$3"
  local app="$archive/Products/Applications/KCode.app"
  local plist="$app/Info.plist"
  local bundle version build families encryption signed_identifier signed_team

  [[ -d "$archive" ]] || fail "archive not found: $archive"
  [[ -f "$plist" ]] || fail "archived Info.plist not found: $plist"

  bundle="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' "$plist")" || fail "archived plist has no CFBundleIdentifier"
  version="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist")" || fail "archived plist has no CFBundleShortVersionString"
  build="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleVersion' "$plist")" || fail "archived plist has no CFBundleVersion"
  families="$(plutil -extract UIDeviceFamily json -o - "$plist" 2>/dev/null | tr -d '[:space:]')" || fail "archived plist has no UIDeviceFamily"
  encryption="$(plutil -extract ITSAppUsesNonExemptEncryption raw -o - "$plist" 2>/dev/null)" || fail "archived plist has no ITSAppUsesNonExemptEncryption"

  [[ "$bundle" == "$BUNDLE_ID" ]] || fail "archived bundle identifier is $bundle, expected $BUNDLE_ID"
  [[ -n "$version" ]] || fail "archived CFBundleShortVersionString is empty"
  if [[ -n "$expected_version" && "$version" != "$expected_version" ]]; then
    fail "archived version is $version, expected $expected_version"
  fi
  [[ -n "$build" && "$build" =~ ^[0-9]+$ ]] || fail "archived CFBundleVersion is not numeric: $build"
  if [[ -n "$expected_build" && "$build" != "$expected_build" ]]; then
    fail "archived build is $build, expected $expected_build"
  fi
  [[ "$families" == "[1,2]" ]] || fail "archived UIDeviceFamily is $families, expected [1,2]"
  [[ "$encryption" == "false" ]] || fail "archived ITSAppUsesNonExemptEncryption is $encryption, expected false"

  codesign --verify --deep --strict "$app" || fail "archived app signature verification failed"
  signed_identifier="$(codesign -dv --verbose=4 "$app" 2>&1 | sed -n 's/^Identifier=//p' | head -n 1)"
  signed_team="$(codesign -dv --verbose=4 "$app" 2>&1 | sed -n 's/^TeamIdentifier=//p' | head -n 1)"
  [[ "$signed_identifier" == "$BUNDLE_ID" ]] || fail "signed identifier is $signed_identifier, expected $BUNDLE_ID"
  [[ "$signed_team" == "$TEAM_ID" ]] || fail "signed team is $signed_team, expected $TEAM_ID"

  echo "verified archive: $archive"
  echo "bundle=$bundle version=$version build=$build deviceFamilies=$families encryption=$encryption team=$signed_team"
}

upload_archive() {
  local archive="$1" options
  if [[ "$ASC_AUTH_MODE" == "api-key" ]]; then
    [[ -n "$ISSUER_ID" ]] || fail "upload requires ASC_ISSUER_ID or ~/.appstoreconnect/issuer_id"
    require_asc_key
  fi

  EXPORT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/kcode-ios-testflight-export.XXXXXX")"
  options="$EXPORT_DIR/ExportOptions.plist"
  mkdir -p "$EXPORT_DIR/upload"

  cat > "$options" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>destination</key>
  <string>upload</string>
  <key>signingStyle</key>
  <string>automatic</string>
  <key>teamID</key>
  <string>534334XM9P</string>
  <key>manageAppVersionAndBuildNumber</key>
  <false/>
</dict>
</plist>
PLIST

  xcodebuild \
    -exportArchive \
    -archivePath "$archive" \
    -exportPath "$EXPORT_DIR/upload" \
    -exportOptionsPlist "$options" \
    "${ASC_AUTH_ARGS[@]}"
}

if [[ "$ASC_AUTH_MODE" == "api-key" ]]; then
  resolve_issuer
fi

ASC_AUTH_ARGS=(-allowProvisioningUpdates)
if [[ "$ASC_AUTH_MODE" == "api-key" && -n "$ISSUER_ID" ]]; then
  ASC_AUTH_ARGS+=(
    -authenticationKeyPath "$ASC_KEY_PATH"
    -authenticationKeyID "$ASC_KEY_ID"
    -authenticationKeyIssuerID "$ISSUER_ID"
  )
fi

if [[ -n "$UPLOAD_ARCHIVE" ]]; then
  if [[ "$ASC_AUTH_MODE" == "api-key" ]]; then
    [[ -n "$ISSUER_ID" ]] || fail "upload requires ASC_ISSUER_ID or ~/.appstoreconnect/issuer_id"
  fi
  verify_archive "$UPLOAD_ARCHIVE" "" ""
  upload_archive "$UPLOAD_ARCHIVE"
  exit 0
fi

if [[ "$ASC_AUTH_MODE" == "api-key" && "$UPLOAD" == "1" && -z "$ISSUER_ID" ]]; then
  fail "--upload requires ASC_ISSUER_ID or ~/.appstoreconnect/issuer_id"
fi
if [[ "$ASC_AUTH_MODE" == "api-key" && -n "$ISSUER_ID" ]]; then
  require_asc_key
fi

BUILD_NUMBER="$(TZ=Asia/Manila date +%Y%m%d%H%M)"
ARCHIVE_DIR="$HOME/Library/Caches/kcode-ios-testflight/$BUILD_NUMBER"
ARCHIVE_PATH="$ARCHIVE_DIR/KCode.xcarchive"

[[ -x "$MOBILE_DIR/node_modules/.bin/expo" ]] || fail "Expo CLI not found at apps/mobile/node_modules/.bin/expo"
[[ ! -e "$ARCHIVE_PATH" ]] || fail "archive already exists: $ARCHIVE_PATH"

(
  cd "$MOBILE_DIR"
  ./node_modules/.bin/expo prebuild --clean --platform ios --no-install
)

(
  cd "$IOS_DIR"
  pod install
)

(
  cd "$REPO_ROOT"
  node scripts/kcode-fix-ios-pbxproj.mjs
)

GENERATED_INFO_PLIST="$IOS_DIR/KCode/Info.plist"
[[ -f "$GENERATED_INFO_PLIST" ]] || fail "generated Info.plist not found: $GENERATED_INFO_PLIST"
APP_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$GENERATED_INFO_PLIST")" || fail "generated Info.plist has no CFBundleShortVersionString"
[[ -n "$APP_VERSION" ]] || fail "generated CFBundleShortVersionString is empty"
set_plist_string "$GENERATED_INFO_PLIST" CFBundleShortVersionString "$APP_VERSION"
set_plist_string "$GENERATED_INFO_PLIST" CFBundleVersion "$BUILD_NUMBER"

mkdir -p "$ARCHIVE_DIR"

archive_args=(
  -workspace "$IOS_DIR/KCode.xcworkspace"
  -scheme KCode
  -configuration Release
  -destination "generic/platform=iOS"
  -archivePath "$ARCHIVE_PATH"
  "${ASC_AUTH_ARGS[@]}"
  DEVELOPMENT_TEAM="$TEAM_ID"
  CODE_SIGN_STYLE=Automatic
)

xcodebuild "${archive_args[@]}" archive
verify_archive "$ARCHIVE_PATH" "$APP_VERSION" "$BUILD_NUMBER"

if [[ "$UPLOAD" == "1" ]]; then
  upload_archive "$ARCHIVE_PATH"
fi

echo "archive: $ARCHIVE_PATH"

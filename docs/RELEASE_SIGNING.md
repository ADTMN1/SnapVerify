# Release signing

SnapVerify Android releases are signed with an upload keystore stored outside the repository.

## Local configuration

- Keystore file: `~/.android/snapverify-upload-key.jks`
- `frontend/android/key.properties` supplies the keystore path, store password, key alias, and key password.
- `key.properties` is gitignored. Never commit it, the keystore, passwords, or signed bundle output.

## Production build

From `frontend/`:

```bash
GRADLE_OPTS="-Dorg.gradle.daemon=false -Dorg.gradle.jvmargs=-Xmx4g" \
  flutter build appbundle --release --dart-define=APP_ENV=prod
```

The Gradle daemon is disabled and heap is capped because the container build environment has limited memory.

## Play App Signing

- Enroll the app in Play App Signing before the first production upload.
- Upload the AAB generated above with the upload key.
- Do not change `applicationId`, keystore alias, or package identity after release.
- If the upload key is lost or compromised, use Play Console's upload-key reset flow; this does not rotate the app signing key used for installed apps.

## Verification checklist

- Confirm `APP_ENV=prod` and that `API_BASE_URL` is unset or HTTPS.
- Confirm the output is under `frontend/build/app/outputs/bundle/release/`.
- Verify the AAB signature before upload.
- Confirm no key material or credentials appear in Git status or logs.

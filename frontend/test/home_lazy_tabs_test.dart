import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';

import 'package:snapverify/domain/entities/auth_tokens.dart';
import 'package:snapverify/domain/repositories/auth_repository.dart';
import 'package:snapverify/presentation/providers/auth_provider.dart';
import 'package:snapverify/presentation/screens/home_screen.dart';
import 'package:snapverify/presentation/widgets/premium_hero_section.dart';

String _token() {
  final payload = {
    'role': 'OWNER',
    'organizationId': 'org-1',
    'exp':
        DateTime.now().add(const Duration(hours: 1)).millisecondsSinceEpoch ~/
        1000,
  };
  final segment = base64Url
      .encode(utf8.encode(jsonEncode(payload)))
      .replaceAll('=', '');
  return 'header.$segment.signature';
}

Map<String, dynamic> _authData() => {
  'tokens': {'accessToken': _token(), 'refreshToken': 'refresh-org-1'},
  'user': {
    'id': 'user-1',
    'fullName': 'Owner',
    'email': 'owner@example.com',
    'status': 'active',
    'createdAt': '2026-01-01T00:00:00Z',
    'updatedAt': '2026-01-01T00:00:00Z',
  },
  'organization': {
    'id': 'org-1',
    'name': 'Business org-1',
    'type': 'restaurant',
    'phone': '',
    'status': 'active',
    'createdAt': '2026-01-01T00:00:00Z',
    'updatedAt': '2026-01-01T00:00:00Z',
  },
  'subscription': {
    'id': 'sub-1',
    'organizationId': 'org-1',
    'planName': 'one_month',
    'status': 'ACTIVE',
    'startDate': '2026-01-01T00:00:00Z',
    'endDate': '2027-01-01T00:00:00Z',
  },
  'roles': [
    {'businessId': 'org-1', 'role': 'OWNER'},
  ],
};

class _FakeAuthRepository implements AuthRepository {
  Map<String, dynamic>? loginResult;
  int branchesCalls = 0;
  int staffCalls = 0;

  @override
  Future<List<dynamic>> getBranches(String accessToken) async {
    branchesCalls++;
    return const [];
  }

  @override
  Future<List<dynamic>> getStaff(String accessToken) async {
    staffCalls++;
    return const [];
  }

  @override
  Future<AuthTokens?> getTokens() async => null;

  @override
  Future<void> clearTokens() async {}

  @override
  Future<Map<String, dynamic>> loginWithPassword(
    String identifier,
    String password, {
    String? organizationId,
    required bool rememberMe,
  }) async => loginResult!;

  @override
  Future<Map<String, dynamic>> getMe(String accessToken) async =>
      throw StateError('unused');

  @override
  Future<void> setSessionOnly(bool value) async {}

  @override
  Future<bool> getRememberMe() async => true;

  @override
  Future<void> saveRememberedLogin(String identifier) async {}

  @override
  Future<void> forgetRememberedLogin() async {}

  @override
  dynamic noSuchMethod(Invocation invocation) =>
      throw UnimplementedError(invocation.memberName.toString());
}

const _summaryJson = '''
{"range":{"from":"2026-01-01","to":"2026-01-01"},"summary":{},
 "byStatus":[],"byProvider":[],"byStaff":[],"daily":[],"recent":[],
 "highRiskPayments":[]}
''';
const _notificationsJson =
    '{"notifications":[],"unreadCount":0,"lastReadAt":null}';

void main() {
  testWidgets(
    'home tabs do not fetch until first activated (lazy IndexedStack gate)',
    (tester) async {
      final calls = <String, int>{};
      http.Response respond(http.Request request) {
        final path = request.url.path;
        calls[path] = (calls[path] ?? 0) + 1;
        if (path.contains('/reports/summary')) {
          return http.Response(_summaryJson, 200);
        }
        if (path.contains('/notifications')) {
          return http.Response(_notificationsJson, 200);
        }
        return http.Response('[]', 200);
      }

      int callsContaining(String fragment) => calls.entries
          .where((e) => e.key.contains(fragment))
          .fold(0, (sum, e) => sum + e.value);

      final repo = _FakeAuthRepository()..loginResult = _authData();
      var disposed = false;
      final container = ProviderContainer(
        overrides: [
          authRepositoryProvider.overrideWithValue(repo),
          httpClientProvider.overrideWithValue(
            MockClient((request) async => respond(request)),
          ),
        ],
      );
      addTearDown(() {
        if (!disposed) container.dispose();
      });

      await container
          .read(authNotifierProvider.notifier)
          .loginWithPassword('owner@example.com', 'pw', rememberMe: true);

      await tester.pumpWidget(
        UncontrolledProviderScope(
          container: container,
          child: const MaterialApp(home: HomeScreen()),
        ),
      );
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 50));
      }

      // Dashboard (tab 0) loaded; untouched tabs must not have fetched.
      expect(repo.branchesCalls, 1);
      expect(repo.staffCalls, 1);
      expect(callsContaining('/payments/history'), 0);
      expect(callsContaining('/payment-accounts'), 0);
      expect(tester.takeException(), isNull);

      // First activation builds HistoryTab exactly once.
      await tester.tap(find.text('History'));
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      expect(callsContaining('/payments/history'), 1);
      expect(callsContaining('/payment-accounts'), 0);
      expect(tester.takeException(), isNull);

      // Accounts tab likewise stays untouched until tapped.
      await tester.tap(find.text('Accounts'));
      for (var i = 0; i < 5; i++) {
        await tester.pump(const Duration(milliseconds: 50));
      }
      expect(callsContaining('/payment-accounts'), 1);
      expect(tester.takeException(), isNull);

      // Cancel the auth refresh timer before the test-zone pending-timer
      // check runs at test end.
      await tester.pumpWidget(const SizedBox.shrink());
      container.dispose();
      disposed = true;
    },
  );

  testWidgets('PremiumHeroSection autoPlay=false pauses auto-scroll', (
    tester,
  ) async {
    // Phone-sized surface so the mobile hero layout (with a sized PageView)
    // is used instead of the wide layout.
    tester.view.physicalSize = const Size(400, 800);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(() {
      tester.view.resetPhysicalSize();
      tester.view.resetDevicePixelRatio();
    });

    // No assets are declared in pubspec, so serve a 1x1 PNG for every asset
    // key through the platform asset channel to keep image resolution quiet.
    final pngBytes = base64Decode(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8Xw8AAwMCAO+ip1sAAAAASUVORK5CYII=',
    );
    // PlatformAssetBundle talks to this channel with raw send() calls whose
    // payload is a StringCodec-encoded key. Answer the manifest request with
    // a properly encoded empty manifest and every other key with PNG bytes.
    tester.binding.defaultBinaryMessenger.setMockMessageHandler(
      'flutter/assets',
      (ByteData? message) async {
        final key = const StringCodec().decodeMessage(message);
        if (key != null && key.contains('AssetManifest')) {
          return const StandardMessageCodec().encodeMessage(
            <String, List<String>>{},
          );
        }
        return ByteData.view(
          pngBytes.buffer,
          pngBytes.offsetInBytes,
          pngBytes.length,
        );
      },
    );
    addTearDown(
      () => tester.binding.defaultBinaryMessenger.setMockMessageHandler(
        'flutter/assets',
        null,
      ),
    );

    final autoPlay = ValueNotifier<bool>(false);

    await tester.pumpWidget(
      ValueListenableBuilder<bool>(
        valueListenable: autoPlay,
        builder: (context, play, _) => MaterialApp(
          home: Scaffold(
            body: PremiumHeroSection(
              imageAssets: const [
                'assets/images/app_icon.png',
                'assets/images/app_icon.png',
              ],
              title: 'Title',
              subtitle: 'Subtitle',
              statusLabel: 'Verified',
              statusColor: Colors.green,
              stats: const [],
              imageDuration: const Duration(milliseconds: 100),
              transitionDuration: const Duration(milliseconds: 10),
              autoPlay: play,
            ),
          ),
        ),
      ),
    );

    double? page() =>
        tester.widget<PageView>(find.byType(PageView)).controller?.page;

    await tester.pump(const Duration(milliseconds: 500));
    expect(page(), 0);

    // Resuming playback advances the pager. Assert within the first
    // interval: with two images the pager would cycle back to 0 at +200ms.
    autoPlay.value = true;
    await tester.pump();
    expect(
      tester
          .widget<PremiumHeroSection>(find.byType(PremiumHeroSection))
          .autoPlay,
      isTrue,
    );
    await tester.pump(const Duration(milliseconds: 150));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 10));
    expect(page(), greaterThan(0));
    expect(tester.takeException(), isNull);

    // Unmount so the periodic auto-scroll timer is cancelled before the
    // pending-timer check at test end.
    await tester.pumpWidget(const SizedBox.shrink());
  });
}

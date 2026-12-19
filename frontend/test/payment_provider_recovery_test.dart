import 'dart:async';
import 'dart:io';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:snapverify/data/datasources/payment_remote_datasource.dart';
import 'package:snapverify/domain/entities/verification_result.dart';
import 'package:snapverify/presentation/providers/auth_provider.dart';
import 'package:snapverify/presentation/providers/payment_provider.dart';

class _FakeAuthNotifier extends AuthNotifier {
  _FakeAuthNotifier(super.ref);
  @override
  Future<String?> ensureFreshAccessToken() async => 'token';
}

class _FakePaymentDatasource extends PaymentRemoteDatasource {
  _FakePaymentDatasource() : super(client: MockClient((_) async => http.Response('{}', 200)));

  int verifyReferenceCalls = 0;
  int verifyImageCalls = 0;
  final referenceNumbers = <String>[];
  final imageOcrTexts = <String?>[];
  final List<Future<VerificationResult> Function()> referenceResponses = [];
  final List<Future<VerificationResult> Function()> imageResponses = [];

  @override
  Future<VerificationResult> verifyByReference({
    required String accessToken,
    required String referenceNumber,
    double? amount,
    String? provider,
    String? suffix,
  }) async {
    final i = verifyReferenceCalls++;
    referenceNumbers.add(referenceNumber);
    return referenceResponses[i]();
  }

  @override
  Future<VerificationResult> verifyByImage({
    required String accessToken,
    required Uint8List imageBytes,
    String mimeType = 'image/jpeg',
    String? ocrText,
  }) async {
    final i = verifyImageCalls++;
    imageOcrTexts.add(ocrText);
    return imageResponses[i]();
  }
}

VerificationResult _result({
  required String status,
  bool verified = false,
  String paymentId = 'p1',
  double amount = 100,
  String currency = 'ETB',
  String tx = 'FT123',
  String message = '',
}) {
  return VerificationResult.fromJson({
    'verified': verified,
    'status': status,
    'paymentId': paymentId,
    'amount': amount,
    'currency': currency,
    'transactionId': tx,
    'reference': tx,
    'paymentDate': '2026-01-01T10:00:00.000Z',
    'verifiedAt': '2026-01-01T10:05:00.000Z',
    'senderName': 'Sender',
    'receiverName': 'Receiver',
    'riskScore': verified ? 0 : 80,
    'message': message,
  });
}

ProviderContainer _container(_FakePaymentDatasource ds) {
  return ProviderContainer(
    overrides: [
      paymentDatasourceProvider.overrideWithValue(ds),
      authNotifierProvider.overrideWith((ref) => _FakeAuthNotifier(ref)),
    ],
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  // Prevent real secure storage channel calls from AuthNotifier restore.
  const channel = MethodChannel('plugins.it_nomads.com/flutter_secure_storage');
  TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
      .setMockMethodCallHandler(channel, (call) async => null);

  group('PaymentNotifier uncertain-network recovery', () {
    test('reference verification forwards a complete OCR reference unchanged', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.add(() async => _result(status: 'FAILED'));
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT26354X21ZZ', provider: 'CBE');

      expect(ds.referenceNumbers, ['FT26354X21ZZ']);
    });

    test('manual numeric reference is forwarded unchanged', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.add(() async => _result(status: 'FAILED'));
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('25111573829174', provider: 'TELEBIRR');

      expect(ds.referenceNumbers, ['25111573829174']);
    });

    test('image verification forwards wrapped OCR text unchanged', () async {
      const ocrText = 'Commercial Bank of Ethiopia\nReference: FT26354\nX21ZZ';
      final ds = _FakePaymentDatasource();
      ds.imageResponses.add(() async => _result(status: 'FAILED'));
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyImage(Uint8List.fromList([1, 2, 3]), ocrText: ocrText);

      expect(ds.imageOcrTexts, [ocrText]);
    });

    test('timeout then successful recovery shows original verified result', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw Exception('Timed out after 180s. Please try again.'),
        () async => _result(status: 'PREVIOUSLY_VERIFIED', verified: true, paymentId: 'orig-1', amount: 250),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT123', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.success);
      expect(state.result?.status, VerificationStatus.previouslyVerified);
      expect(state.result?.isSuccess, true);
      expect(state.result?.paymentId, 'orig-1');
      expect(state.result?.amount, 250);
      expect(state.result?.transactionId, 'FT123');
      expect(ds.verifyReferenceCalls, 2);
    });

    test('socket exception then PREVIOUSLY_VERIFIED recovers original result', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw const SocketException('Connection reset by peer'),
        () async => _result(status: 'PREVIOUSLY_VERIFIED', verified: true, paymentId: 'orig-2'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT999', provider: 'TELEBIRR');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.success);
      expect(state.result?.status, VerificationStatus.previouslyVerified);
      expect(state.result?.paymentId, 'orig-2');
      expect(ds.verifyReferenceCalls, 2);
    });

    test('recovery returns actual rejection (shows rejection, not success)', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw TimeoutException('timed out'),
        () async => _result(status: 'FAILED', verified: false, message: 'Transaction not found.'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT404', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.success);
      expect(state.result?.status, VerificationStatus.failed);
      expect(state.result?.verified, false);
      expect(state.result?.message, 'Transaction not found.');
      expect(ds.verifyReferenceCalls, 2);
    });

    test('recovery endpoint is unavailable shows actual error', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw TimeoutException('timed out'),
        () async => throw Exception('Verification service is temporarily unavailable. Please try again in a few minutes.'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT123', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.error);
      expect(state.errorMessage, contains('temporarily unavailable'));
      expect(ds.verifyReferenceCalls, 2);
    });

    test('recovery attempts are bounded when network stays uncertain', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw TimeoutException('timed out'),
        () async => throw const SocketException('no internet'),
        () async => throw TimeoutException('timed out again'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT123', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.error);
      expect(state.errorMessage, contains("couldn't confirm the verification result"));
      expect(ds.verifyReferenceCalls, 3); // 1 original + 2 recovery attempts
    });

    test('image/PDF timeout does not falsely show payment success', () async {
      final ds = _FakePaymentDatasource();
      ds.imageResponses.addAll([
        () async => throw TimeoutException('timed out'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyImage(Uint8List.fromList([1, 2, 3]), ocrText: 'CBE FT123');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.error);
      expect(state.errorMessage, contains("couldn't confirm the verification result"));
      expect(state.result, isNull);
      expect(ds.verifyImageCalls, 1);
      expect(ds.verifyReferenceCalls, 0);
    });

    test('authentication error does not trigger recovery', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw Exception('401 Invalid or expired token'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT123', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.error);
      expect(state.errorMessage, contains('Session expired'));
      expect(ds.verifyReferenceCalls, 1);
    });

    test('provider error is not treated as uncertain network', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => throw Exception('Verification service is temporarily unavailable. Please try again in a few minutes.'),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FT123', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.error);
      expect(state.errorMessage, contains('temporarily unavailable'));
      expect(ds.verifyReferenceCalls, 1);
    });

    test('existing PREVIOUSLY_VERIFIED response displays original payment details', () async {
      final ds = _FakePaymentDatasource();
      ds.referenceResponses.addAll([
        () async => _result(
              status: 'PREVIOUSLY_VERIFIED',
              verified: true,
              paymentId: 'pay-original',
              amount: 555.5,
              tx: 'FTORIG',
              message: 'Previously verified. Showing the original payment record.',
            ),
      ]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyReference('FTORIG', provider: 'CBE');

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.success);
      expect(state.result?.status, VerificationStatus.previouslyVerified);
      expect(state.result?.isSuccess, true);
      expect(state.result?.paymentId, 'pay-original');
      expect(state.result?.amount, 555.5);
      expect(state.result?.transactionId, 'FTORIG');
      expect(state.result?.paymentDate, isNotNull);
      expect(ds.verifyReferenceCalls, 1);
    });

    test('image uncertain failure does not call reference recovery', () async {
      final ds = _FakePaymentDatasource();
      ds.imageResponses.addAll([() async => throw const SocketException('offline')]);
      final container = _container(ds);
      addTearDown(container.dispose);

      await container.read(paymentProvider.notifier).verifyImage(Uint8List.fromList([9]));

      final state = container.read(paymentProvider);
      expect(state.status, PaymentVerifyStatus.error);
      expect(state.errorMessage, contains("couldn't confirm the verification result"));
      expect(ds.verifyReferenceCalls, 0);
      expect(ds.verifyImageCalls, 1);
    });
  });
}

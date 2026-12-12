import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:snapverify/domain/entities/verification_result.dart';
import 'package:snapverify/presentation/providers/payment_provider.dart';
import 'package:snapverify/presentation/screens/camera_tab.dart';
import 'package:snapverify/theme/app_tokens.dart';

VerificationResult _result({
  required String status,
  bool verified = false,
  String message = '',
}) {
  return VerificationResult.fromJson({
    'verified': verified,
    'status': status,
    'paymentId': 'p1',
    'amount': 100,
    'currency': 'ETB',
    'transactionId': 'FT123',
    'reference': 'FT123',
    'paymentDate': '2026-01-01T10:00:00.000Z',
    'verifiedAt': '2026-01-01T10:05:00.000Z',
    'senderName': 'Sender',
    'receiverName': 'Receiver',
    'riskScore': verified ? 0 : 80,
    'message': message,
  });
}

void main() {
  group('resolveVerifyResultPresentation', () {
    test('provider-duplicate messaging remains unchanged and uses backend message', () {
      final p = resolveVerifyResultPresentation(
        PaymentState(
          status: PaymentVerifyStatus.success,
          result: _result(
            status: 'PROVIDER_DUPLICATE',
            message: 'Provider says duplicate for this business context.',
          ),
        ),
      );

      expect(p.title, 'Provider Duplicate');
      expect(p.subtitle, 'Provider says duplicate for this business context.');
      expect(p.color, AppTokens.warning);
      expect(p.icon, Icons.warning_amber_rounded);
    });

    test('provider-duplicate fallback message remains unchanged', () {
      final p = resolveVerifyResultPresentation(
        PaymentState(
          status: PaymentVerifyStatus.success,
          result: _result(status: 'PROVIDER_DUPLICATE', message: ''),
        ),
      );

      expect(p.title, 'Provider Duplicate');
      expect(
        p.subtitle,
        'The provider recognizes this receipt, but no matching payment record exists for your business.',
      );
    });

    test('connection-lost uncertain transport shows Connection Lost warning state', () {
      final p = resolveVerifyResultPresentation(
        const PaymentState(
          status: PaymentVerifyStatus.error,
          errorMessage:
              "Connection lost. We couldn't confirm the verification result. Please check your connection and retry.",
        ),
      );

      expect(p.title, 'Connection Lost');
      expect(
        p.subtitle,
        "Connection lost. We couldn't confirm the verification result. Please check your connection and retry.",
      );
      expect(p.color, AppTokens.warning);
      expect(p.icon, Icons.cloud_off_rounded);
    });

    test('genuine payment rejection still displays Verification Failed', () {
      final p = resolveVerifyResultPresentation(
        PaymentState(
          status: PaymentVerifyStatus.success,
          result: _result(status: 'FAILED', message: 'Transaction not found.'),
        ),
      );

      expect(p.title, 'Verification Failed');
      expect(p.subtitle, 'Transaction not found.');
      expect(p.color, AppTokens.error);
      expect(p.icon, Icons.cancel_rounded);
    });

    test('provider-unavailable result retains existing title/message', () {
      final p = resolveVerifyResultPresentation(
        PaymentState(
          status: PaymentVerifyStatus.success,
          result: _result(
            status: 'PROVIDER_UNAVAILABLE',
            message: 'Verification service is temporarily unavailable. Please try again in a few minutes.',
          ),
        ),
      );

      expect(p.title, 'Provider Unavailable');
      expect(
        p.subtitle,
        'Verification service is temporarily unavailable. Please try again in a few minutes.',
      );
      expect(p.color, AppTokens.warning);
      expect(p.icon, Icons.cloud_off_rounded);
    });

    test('non-connection-lost error keeps Verification Unavailable title', () {
      final p = resolveVerifyResultPresentation(
        const PaymentState(
          status: PaymentVerifyStatus.error,
          errorMessage:
              'Verification service is temporarily unavailable. Please try again in a few minutes.',
        ),
      );

      expect(p.title, 'Verification Unavailable');
      expect(
        p.subtitle,
        'Verification service is temporarily unavailable. Please try again in a few minutes.',
      );
      expect(p.color, AppTokens.warning);
      expect(p.icon, Icons.cloud_off_rounded);
    });
  });
}

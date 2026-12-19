import 'dart:async';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;
import '../../data/datasources/payment_remote_datasource.dart';
import '../../core/utils/ocr_parser.dart';
import '../../domain/entities/verification_result.dart';
import 'auth_provider.dart';
import 'notifications_provider.dart';
import 'reports_provider.dart';

final paymentDatasourceProvider = Provider<PaymentRemoteDatasource>((ref) {
  return PaymentRemoteDatasource(client: ref.watch(httpClientProvider));
});

// ── State ─────────────────────────────────────────────────────────────────────
enum PaymentVerifyStatus { idle, loading, success, error }

class PaymentState {
  final PaymentVerifyStatus status;
  final VerificationResult? result;
  final String? errorMessage;

  const PaymentState({
    this.status = PaymentVerifyStatus.idle,
    this.result,
    this.errorMessage,
  });

  PaymentState copyWith({
    PaymentVerifyStatus? status,
    VerificationResult? result,
    String? errorMessage,
  }) {
    return PaymentState(
      status: status ?? this.status,
      result: result ?? this.result,
      errorMessage: errorMessage ?? this.errorMessage,
    );
  }
}

// ── Notifier ──────────────────────────────────────────────────────────────────
class PaymentNotifier extends StateNotifier<PaymentState> {
  final Ref ref;

  PaymentNotifier(this.ref) : super(const PaymentState());

  static const _maxRecoveryAttempts = 2;
  static const _recoveryDelay = Duration(milliseconds: 1200);

  Future<String?> _freshToken() =>
      ref.read(authNotifierProvider.notifier).ensureFreshAccessToken();

  bool _isSessionExpired(Object e) {
    final msg = e.toString();
    return msg.contains('401') ||
        msg.contains('Invalid or expired token') ||
        msg.contains('Unauthorized') ||
        msg.toLowerCase().contains('session expired');
  }

  bool _isUncertainTransportError(Object e) {
    if (e is TimeoutException || e is SocketException || e is http.ClientException) {
      return true;
    }
    final msg = e.toString().toLowerCase();
    return msg.contains('timed out') ||
        msg.contains('timeout') ||
        msg.contains('socketexception') ||
        msg.contains('failed host lookup') ||
        msg.contains('connection reset') ||
        msg.contains('connection closed') ||
        msg.contains('connection aborted') ||
        msg.contains('network is unreachable') ||
        msg.contains('software caused connection abort') ||
        msg.contains('broken pipe');
  }

  Future<VerificationResult?> _recoverReferenceResult({
    required String accessToken,
    required String referenceNumber,
    double? amount,
    String? provider,
    String? suffix,
  }) async {
    final ds = ref.read(paymentDatasourceProvider);
    for (var attempt = 0; attempt < _maxRecoveryAttempts; attempt++) {
      if (attempt > 0) {
        await Future<void>.delayed(_recoveryDelay);
      }
      try {
        return await ds.verifyByReference(
          accessToken: accessToken,
          referenceNumber: referenceNumber,
          amount: amount,
          provider: provider,
          suffix: suffix,
        );
      } catch (e) {
        if (_isSessionExpired(e)) rethrow;
        if (_isUncertainTransportError(e)) {
          debugPrint(
            '[PaymentProvider] recovery attempt ${attempt + 1} failed with uncertain transport: $e',
          );
          continue;
        }
        rethrow;
      }
    }
    return null;
  }

  /// Verify from captured image bytes. [ocrText] is the on-device OCR text
  /// of the receipt (required by the provider for image verification; the
  /// backend rejects image uploads without it).
  Future<void> verifyImage(Uint8List imageBytes, {String? ocrText}) async {
    final token = await _freshToken();
    debugPrint(
      '[PaymentProvider] verifyImage endpoint=/payments/verify-image '
      'ocrChars=${ocrText?.length ?? 0} '
      'token=${token != null ? "present" : "MISSING"}',
    );

    if (token == null) {
      state = state.copyWith(
        status: PaymentVerifyStatus.error,
        errorMessage: 'Not authenticated — please log in again',
      );
      return;
    }

    state = state.copyWith(status: PaymentVerifyStatus.loading);
    debugPrint(
      '[PaymentProvider] verifyImage → datasource '
      'endpoint=/payments/verify-image (${imageBytes.length} image bytes)',
    );

    try {
      final ds = ref.read(paymentDatasourceProvider);
      final result = await ds.verifyByImage(
        accessToken: token,
        imageBytes: imageBytes,
        ocrText: ocrText,
      );
      debugPrint(
        '[PaymentProvider] verifyImage success verified=${result.verified}',
      );
      state = state.copyWith(
        status: PaymentVerifyStatus.success,
        result: result,
      );
      ref.invalidate(reportSummaryProvider);
      ref.invalidate(notificationsProvider);
    } catch (e) {
      debugPrint('[PaymentProvider] verifyImage error: $e');
      if (_isSessionExpired(e)) {
        state = state.copyWith(
          status: PaymentVerifyStatus.error,
          errorMessage: 'Session expired — please log in again',
        );
        return;
      }
      if (_isUncertainTransportError(e)) {
        // No trustworthy pre-provider reference exists for image/PDF scans.
        // Do not guess or mark success locally.
        state = state.copyWith(
          status: PaymentVerifyStatus.error,
          errorMessage:
              "Connection lost. We couldn't confirm the verification result. Please check your connection and retry.",
        );
        return;
      }
      final msg = e.toString().replaceFirst('Exception: ', '');
      state = state.copyWith(
        status: PaymentVerifyStatus.error,
        errorMessage: msg,
      );
    }
  }

  /// Verify from reference number
  Future<void> verifyReference(
    String referenceNumber, {
    double? amount,
    String? provider,
    String? suffix,
  }) async {
    final token = await _freshToken();
    debugPrint(
      '[PaymentProvider] verifyReference endpoint=/payments/verify '
      'reference=${OcrParser.maskReference(referenceNumber)} '
      'referenceLength=${referenceNumber.length} provider=$provider '
      'hasSuffix=${suffix != null && suffix.isNotEmpty} '
      'token=${token != null ? "present" : "MISSING"}',
    );

    if (token == null) {
      state = state.copyWith(
        status: PaymentVerifyStatus.error,
        errorMessage: 'Not authenticated — please log in again',
      );
      return;
    }

    state = state.copyWith(status: PaymentVerifyStatus.loading);

    try {
      final ds = ref.read(paymentDatasourceProvider);
      final result = await ds.verifyByReference(
        accessToken: token,
        referenceNumber: referenceNumber,
        amount: amount,
        provider: provider,
        suffix: suffix,
      );
      debugPrint(
        '[PaymentProvider] verifyReference success verified=${result.verified}',
      );
      state = state.copyWith(
        status: PaymentVerifyStatus.success,
        result: result,
      );
      ref.invalidate(reportSummaryProvider);
      ref.invalidate(notificationsProvider);
    } catch (e) {
      debugPrint('[PaymentProvider] verifyReference error: $e');
      if (_isSessionExpired(e)) {
        state = state.copyWith(
          status: PaymentVerifyStatus.error,
          errorMessage: 'Session expired — please log in again',
        );
        return;
      }
      if (_isUncertainTransportError(e)) {
        try {
          final recovered = await _recoverReferenceResult(
            accessToken: token,
            referenceNumber: referenceNumber,
            amount: amount,
            provider: provider,
            suffix: suffix,
          );
          if (recovered != null) {
            state = state.copyWith(
              status: PaymentVerifyStatus.success,
              result: recovered,
            );
            ref.invalidate(reportSummaryProvider);
            ref.invalidate(notificationsProvider);
            return;
          }
          state = state.copyWith(
            status: PaymentVerifyStatus.error,
            errorMessage:
                "Connection lost. We couldn't confirm the verification result. Please check your connection and retry.",
          );
          return;
        } catch (recoveryError) {
          debugPrint('[PaymentProvider] verifyReference recovery error: $recoveryError');
          if (_isSessionExpired(recoveryError)) {
            state = state.copyWith(
              status: PaymentVerifyStatus.error,
              errorMessage: 'Session expired — please log in again',
            );
            return;
          }
          if (_isUncertainTransportError(recoveryError)) {
            state = state.copyWith(
              status: PaymentVerifyStatus.error,
              errorMessage:
                  "Connection lost. We couldn't confirm the verification result. Please check your connection and retry.",
            );
            return;
          }
          state = state.copyWith(
            status: PaymentVerifyStatus.error,
            errorMessage: recoveryError.toString().replaceFirst('Exception: ', ''),
          );
          return;
        }
      }

      final msg = e.toString().replaceFirst('Exception: ', '');
      state = state.copyWith(
        status: PaymentVerifyStatus.error,
        errorMessage: msg,
      );
    }
  }

  void reset() => state = const PaymentState();
}

final paymentProvider = StateNotifierProvider<PaymentNotifier, PaymentState>((
  ref,
) {
  return PaymentNotifier(ref);
});

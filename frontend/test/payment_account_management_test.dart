import 'package:flutter_test/flutter_test.dart';
import 'package:snapverify/domain/entities/payment_account.dart';
import 'package:snapverify/presentation/screens/manage/payment_account_management_screen.dart';

void main() {
  group('Telebirr payment account validation', () {
    test('normalizes Ethiopian phone formats to canonical local number', () {
      expect(normalizeEthiopianPhoneForPaymentAccount('0912345678'), '0912345678');
      expect(normalizeEthiopianPhoneForPaymentAccount('+251912345678'), '0912345678');
      expect(normalizeEthiopianPhoneForPaymentAccount('251912345678'), '0912345678');
      expect(normalizeEthiopianPhoneForPaymentAccount(' 09 12-345 678 '), '0912345678');
    });

    test('empty Telebirr number blocks submission', () {
      final error = validatePaymentAccountNumber(
        value: '   ',
        providerName: PaymentProvider.TELEBIRR.name,
      );
      expect(error, isNotNull);
      expect(error, contains('required'));
    });

    test('invalid Telebirr number shows validation error', () {
      final error = validatePaymentAccountNumber(
        value: '09123',
        providerName: PaymentProvider.TELEBIRR.name,
      );
      expect(error, isNotNull);
      expect(error, contains('valid phone number'));
    });

    test('valid Telebirr number allows submission', () {
      expect(
        validatePaymentAccountNumber(
          value: '0912345678',
          providerName: PaymentProvider.TELEBIRR.name,
        ),
        isNull,
      );
      expect(
        validatePaymentAccountNumber(
          value: '+251912345678',
          providerName: PaymentProvider.TELEBIRR.name,
        ),
        isNull,
      );
      expect(
        validatePaymentAccountNumber(
          value: '251912345678',
          providerName: PaymentProvider.TELEBIRR.name,
        ),
        isNull,
      );
    });

    test('masked account number is never accepted during Telebirr edit', () {
      final error = validatePaymentAccountNumber(
        value: '',
        providerName: PaymentProvider.TELEBIRR.name,
        existingMaskedAccountNumber: '09****5678',
      );
      expect(error, isNotNull);
      expect(error, contains('full Telebirr phone number'));

      expect(isValidEthiopianPhoneForPaymentAccount('09****5678'), isFalse);
      expect(normalizeEthiopianPhoneForPaymentAccount('09****5678'), isNot('0912345678'));
    });

    test('non-Telebirr providers keep existing optional behavior', () {
      expect(
        validatePaymentAccountNumber(
          value: '',
          providerName: PaymentProvider.CBE.name,
        ),
        isNull,
      );
    });
  });
}

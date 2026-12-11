// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Oromo (`om`).
class AppLocalizationsOm extends AppLocalizations {
  AppLocalizationsOm([String locale = 'om']) : super(locale);

  @override
  String get welcomeBack => 'Galatoomi!';

  @override
  String get signInContinue => 'Itti fufuuf gargaar';

  @override
  String get phoneNumber => 'Lakk. Saalixa';

  @override
  String get password => 'Jecha Talaqaa';

  @override
  String get organizationId => 'Lakk. Maqaa gosaagii (Himaata)';

  @override
  String get forgotPassword => 'Jecha talaqaan dhufe?';

  @override
  String get signIn => 'Galmaa';

  @override
  String get createAccount => 'Akaawuntii Uum';

  @override
  String get noAccount => 'Akaawuntii hin qabduu? ';

  @override
  String get receivedInvitation => 'Qophii dhufe? ';

  @override
  String get activateInvitation => 'Qophii kottu gargaar';

  @override
  String get register => 'Galmaa';

  @override
  String get createNewAccount => 'Akaawuntii haaraa uum';

  @override
  String get email => 'Imeelii';

  @override
  String get verifyContinue => 'Hubadhuu fi Itti fufu';

  @override
  String get fullName => 'Maqaa guutuu';

  @override
  String get businessName => 'Maqaa gosaagii';

  @override
  String get businessType => 'Gosa gosaagii';

  @override
  String get city => 'Magalaa';

  @override
  String get confirmPassword => 'Jecha talaqaa hubadhu';

  @override
  String get verifyPhone => 'Lakk. Saalixa hubadhu';

  @override
  String get next => 'Iti aan';

  @override
  String get registerNow => 'Amma galmaa';

  @override
  String get alreadyHaveAccount => 'Akaawuntii qabaatta? ';

  @override
  String get loginNow => 'Amma galmaa';

  @override
  String get error => 'Dogoggora';

  @override
  String get anErrorOccurred => 'Dogoggora dhufe';

  @override
  String get retry => 'Irra deebi\'ii yaali';

  @override
  String get emailRequired => 'Imeelii barbaachisaa dha.';

  @override
  String get invalidEmail => 'Imeelii sirrii fayyadama.';

  @override
  String get resetCodeSent =>
      'Akaawuntii jiraachuu danda\'a, koodii jijjirumsa lafayyee.';

  @override
  String get newResetCodeSent => 'Koodii jijjirumsa haaraa lafayyee!';

  @override
  String get otpRequired => 'Koodii hubannoo barbaachisaa dha.';

  @override
  String get otpSixDigits => 'Koodii hubannoo 6 ibsi lafayyee jira.';

  @override
  String get passwordRequired => 'Jecha talaqaa barbaachisaa dha.';

  @override
  String get passwordMinLength =>
      'Jecha talaqaa 8 ibsiin hundaa\'ee lafayyee jira.';

  @override
  String get confirmPasswordRequired => 'Jecha talaqaa hubadhu.';

  @override
  String get passwordsDoNotMatch => 'Jechoota talaqaa hin wal-midamne.';

  @override
  String get passwordResetSuccess => 'Jecha talaqaa dhugaa jijjiramtee!';

  @override
  String get resendCode => 'Koodii irra deebi\'i';

  @override
  String resendCodeTimer(Object timer) {
    return 'Koodii irra deebi\'i ($timer)';
  }

  @override
  String get forgotPasswordTitle => 'Jecha Talaqaan Dhufe?';

  @override
  String get resetPasswordTitle => 'Jecha Talaqaa Haaraa';

  @override
  String get forgotPasswordSubtitle =>
      'Imeelii kee galchi, koodii hubannoo isin ilaalchisuu danda\'a';

  @override
  String get resetPasswordSubtitle =>
      'Koodii hubannoo fi jecha talaqaa haaraa galchi';

  @override
  String get verificationCodeLabel => 'Koodii hubannoo';

  @override
  String get sendCodeButton => 'Koodii ilaali';

  @override
  String get resetPasswordButton => 'Jecha talaqaa jijjiru';

  @override
  String get tryAgainButton => 'Irra deebi\'i';
}

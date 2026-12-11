// ignore: unused_import
import 'package:intl/intl.dart' as intl;
import 'app_localizations.dart';

// ignore_for_file: type=lint

/// The translations for Amharic (`am`).
class AppLocalizationsAm extends AppLocalizations {
  AppLocalizationsAm([String locale = 'am']) : super(locale);

  @override
  String get welcomeBack => 'እንኳን ደህና መጡ!';

  @override
  String get signInContinue => 'ለመቀጠል ግብይት ይድርጉ';

  @override
  String get phoneNumber => 'ስልክ ቁጥር';

  @override
  String get password => 'የይለፍ ቃል';

  @override
  String get organizationId => 'የድርጅት መታወቂያ (አማራጭ)';

  @override
  String get forgotPassword => 'የይለፍ ቃልን ረሳኽው?';

  @override
  String get signIn => 'ግብይት';

  @override
  String get createAccount => 'አካውንት ፍጠር';

  @override
  String get noAccount => 'አካውንት የለዎትም? ';

  @override
  String get receivedInvitation => 'ጋብዣ ተቀብለዋል? ';

  @override
  String get activateInvitation => 'ጋብዣን አስጀምር';

  @override
  String get register => 'ይመዝገቡ';

  @override
  String get createNewAccount => 'አዲስ አካውንት ፍጠር';

  @override
  String get email => 'ኢሜይል';

  @override
  String get verifyContinue => 'አረጋግጥ እና ቀጣይ';

  @override
  String get fullName => 'ሙሉ ስም';

  @override
  String get businessName => 'የንግድ ስም';

  @override
  String get businessType => 'የንግድ አይነት';

  @override
  String get city => 'ከተማ';

  @override
  String get confirmPassword => 'የይለፍ ቃል አረጋግጥ';

  @override
  String get verifyPhone => 'ስልክ ቁጥር አረጋግጥ';

  @override
  String get next => 'ቀጣይ';

  @override
  String get registerNow => 'አሁን ይመዝገቡ';

  @override
  String get alreadyHaveAccount => 'አካውንት አለዎት? ';

  @override
  String get loginNow => 'አሁን ይግቡ';

  @override
  String get error => 'ስህተት';

  @override
  String get anErrorOccurred => 'ስህተት ተከስቷል';

  @override
  String get retry => 'እንደገና ሞክር';

  @override
  String get emailRequired => 'ኢሜይል ያስፈልጋል።';

  @override
  String get invalidEmail => 'እባክዎ ትክክለኛ የኢሜይል አድራሻ ያስገቡ።';

  @override
  String get resetCodeSent => 'አካውንቱ ከተገኘ የማስቀረት ኮድ ተላከውነት ተልኳል።';

  @override
  String get newResetCodeSent => 'አዲስ የማስቀረት ኮድ ተልኳል!';

  @override
  String get otpRequired => 'የማረጋገጫ ኮድ ያስፈልጋል።';

  @override
  String get otpSixDigits => 'የማረጋገጫ ኮድ ፲ ቁጥሮች መሆን አለበት።';

  @override
  String get passwordRequired => 'የይለፍ ቃል ያስፈልጋል።';

  @override
  String get passwordMinLength => 'የይለፍ ቃል ፰ ቁልፎች ከመጠን በላይ መሆን አለበት።';

  @override
  String get confirmPasswordRequired => 'እባክዎ የይለፍ ቃልን አረጋግጡ።';

  @override
  String get passwordsDoNotMatch => 'የይለፍ ቃሎች አይመሳሰሉም።';

  @override
  String get passwordResetSuccess => 'የይለፍ ቃል በተሳካ ሁኔታ ተቀየረ!';

  @override
  String get resendCode => 'ኮዱን እንደገና ላክ';

  @override
  String resendCodeTimer(Object timer) {
    return 'ኮዱን እንደገና ላክ ($timer)';
  }

  @override
  String get forgotPasswordTitle => 'የይለፍ ቃል ረሳችሁ?';

  @override
  String get resetPasswordTitle => 'የይለፍ ቃል አዲስ ያድርጉ';

  @override
  String get forgotPasswordSubtitle => 'ኢሜይልዎን ያስገቡ እና የማረጋገጫ ኮድ እንዲልክ ያድርግ';

  @override
  String get resetPasswordSubtitle => 'የማረጋገጫ ኮዱን እና አዲሱን የይለፍ ቃል ያስገቡ';

  @override
  String get verificationCodeLabel => 'የማረጋገጫ ኮድ';

  @override
  String get sendCodeButton => 'ኮድ ላክ';

  @override
  String get resetPasswordButton => 'የይለፍ ቃል አዲስ ያድርጉ';

  @override
  String get tryAgainButton => 'እንደገና ሞክር';
}

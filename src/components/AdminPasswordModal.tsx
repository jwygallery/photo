import { useState, useEffect, FormEvent } from 'react';
import QRCode from 'qrcode';
import {
  fetchAdminAuthStatus,
  startGoogleOtpEnrollment,
  loginAdminWithOtp,
  confirmGoogleOtpEnrollment,
} from '../services/adminAuth.ts';

interface AdminPasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

interface PendingOtpEnrollmentState {
  otpSetupToken: string;
  otpauthUri: string;
  secret: string;
  qrDataUrl: string;
}

export default function AdminPasswordModal({
  isOpen,
  onClose,
  onSuccess,
}: AdminPasswordModalProps) {
  const [otpCode, setOtpCode] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [productionConfigMissing, setProductionConfigMissing] = useState(false);
  const [pendingEnrollment, setPendingEnrollment] = useState<PendingOtpEnrollmentState | null>(null);
  const [copiedSecret, setCopiedSecret] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setError(null);
    setOtpCode('');
    setPendingEnrollment(null);
    setCopiedSecret(false);
    setIsCheckingStatus(true);

    async function loadAuthState() {
      try {
        const status = await fetchAdminAuthStatus();
        if (cancelled) return;

        setProductionConfigMissing(Boolean(status.productionConfigMissing));

        if (status.setupRequired && !status.totpConfigured) {
          const enrollment = await startGoogleOtpEnrollment();
          if (cancelled) return;
          const qrDataUrl = await QRCode.toDataURL(enrollment.otpauthUri, {
            width: 220,
            margin: 2,
            color: { dark: '#000000', light: '#FFFFFF' },
          });
          if (cancelled) return;
          setPendingEnrollment({
            otpSetupToken: enrollment.otpSetupToken,
            otpauthUri: enrollment.otpauthUri,
            secret: enrollment.secret,
            qrDataUrl,
          });
        }
      } catch (err: any) {
        if (!cancelled) {
          setProductionConfigMissing(false);
          setError(
            err?.message ||
              'Unable to reach the authentication server. Verify that the backend server is running and API_BASE_URL is configured.'
          );
        }
      } finally {
        if (!cancelled) {
          setIsCheckingStatus(false);
        }
      }
    }

    void loadAuthState();

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const sanitizeOtpInput = (value: string) => value.replace(/\D/g, '').slice(0, 6);

  const handleCopySecret = async () => {
    if (!pendingEnrollment?.secret) return;
    try {
      await navigator.clipboard.writeText(pendingEnrollment.secret);
      setCopiedSecret(true);
      setTimeout(() => setCopiedSecret(false), 2000);
    } catch {
      // Clipboard unsupported
    }
  };

  const handleResetAndClose = () => {
    setOtpCode('');
    setError(null);
    setPendingEnrollment(null);
    onClose();
  };

  const handleConfirmEnrollmentSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pendingEnrollment) return;
    setError(null);

    const cleanCode = sanitizeOtpInput(otpCode);
    if (cleanCode.length !== 6) {
      setError('Google Authenticator(Google OTP) 앱에 표시된 6자리 숫자를 입력하세요.');
      return;
    }

    try {
      setIsVerifying(true);
      await confirmGoogleOtpEnrollment(pendingEnrollment.otpSetupToken, cleanCode);
      setOtpCode('');
      setPendingEnrollment(null);
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'OTP 코드가 올바르지 않습니다. 다시 확인해 주세요.');
    } finally {
      setIsVerifying(false);
    }
  };

  const handleOtpLoginSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    if (productionConfigMissing) {
      setError('Production server requires ADMIN_TOTP_SECRET in environment secrets.');
      return;
    }

    const cleanOtp = sanitizeOtpInput(otpCode);
    if (cleanOtp.length !== 6) {
      setError('Google OTP 앱의 6자리 인증 코드를 입력하세요.');
      return;
    }

    try {
      setIsVerifying(true);
      await loginAdminWithOtp(cleanOtp);
      setOtpCode('');
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Invalid Google OTP code. Please try again.');
    } finally {
      setIsVerifying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm select-none">
      <div className="bg-[#0A0A0A] border border-white/20 w-full max-w-md p-6 sm:p-8 space-y-6 shadow-2xl shadow-black max-h-[92vh] overflow-y-auto">
        {pendingEnrollment ? (
          <>
            <div className="space-y-1">
              <div className="font-sans text-[11px] text-neutral-400 uppercase tracking-[0.2em]">
                INITIAL SECURITY SETUP
              </div>
              <h2 className="text-xl sm:text-2xl font-light tracking-tight text-white font-sans">
                GOOGLE OTP ENROLLMENT
              </h2>
              <p className="text-neutral-400 text-xs sm:text-sm font-light pt-1 leading-relaxed">
                스마트폰의 <span className="text-white">Google Authenticator (Google OTP)</span> 앱으로 아래 QR 코드를 스캔한 뒤, 표시되는 6자리 코드를 입력해 관리자 인증을 활성화하세요.
              </p>
            </div>

            <div className="flex flex-col items-center gap-3 p-4 border border-white/15 bg-neutral-950">
              <div className="bg-white p-2">
                <img
                  src={pendingEnrollment.qrDataUrl}
                  alt="Google OTP QR Code"
                  className="w-44 h-44 block"
                />
              </div>

              <div className="w-full space-y-1 pt-1">
                <div className="flex items-center justify-between text-[10px] font-mono uppercase text-neutral-400">
                  <span>Manual / ADMIN_TOTP_SECRET Key</span>
                  <button
                    type="button"
                    onClick={handleCopySecret}
                    className="px-2 py-0.5 bg-neutral-900 border border-white/20 hover:border-white text-white cursor-pointer"
                  >
                    {copiedSecret ? 'Copied' : 'Copy'}
                  </button>
                </div>
                <div className="bg-black border border-white/10 px-2.5 py-2 font-mono text-[11px] text-white break-all select-all">
                  {pendingEnrollment.secret}
                </div>
                <p className="text-[11px] text-neutral-500 font-light leading-relaxed pt-1">
                  서버 재시작 후에도 같은 OTP를 계속 쓰려면 위 키를 서버 환경 변수{' '}
                  <span className="font-mono text-neutral-300">ADMIN_TOTP_SECRET</span>에 저장하세요.
                </p>
              </div>
            </div>

            <form onSubmit={handleConfirmEnrollmentSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-[11px] font-sans uppercase tracking-[0.15em] text-neutral-400">
                  6-DIGIT GOOGLE OTP CODE
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => {
                    setOtpCode(sanitizeOtpInput(e.target.value));
                    if (error) setError(null);
                  }}
                  placeholder="000000"
                  disabled={isVerifying}
                  className="w-full bg-black border border-white/20 px-3.5 py-2.5 text-white font-mono tracking-[0.35em] text-center text-base focus:outline-hidden focus:border-white transition-colors"
                />
              </div>

              {error && (
                <div className="p-3 bg-red-950/30 border border-red-900/60 text-red-400 text-xs font-light tracking-tight">
                  {error}
                </div>
              )}

              <div className="pt-2 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={handleResetAndClose}
                  className="px-4 py-2 border border-neutral-800 hover:border-neutral-600 bg-transparent text-neutral-400 hover:text-white font-sans text-xs uppercase tracking-[0.15em] cursor-pointer transition-colors"
                >
                  CANCEL
                </button>
                <button
                  type="submit"
                  disabled={isVerifying || otpCode.length !== 6}
                  className="px-5 py-2 bg-white text-black hover:bg-neutral-200 disabled:opacity-50 border border-white font-sans text-xs uppercase tracking-[0.15em] font-medium cursor-pointer transition-colors"
                >
                  {isVerifying ? 'ACTIVATING...' : 'ACTIVATE OTP & ENTER →'}
                </button>
              </div>
            </form>
          </>
        ) : (
          <>
            <div className="space-y-1">
              <div className="font-sans text-[11px] text-neutral-400 uppercase tracking-[0.2em]">
                GOOGLE OTP SECURITY GATE
              </div>
              <h2 className="text-xl sm:text-2xl font-light tracking-tight text-white font-sans">
                ADMIN ACCESS
              </h2>
              <p className="text-neutral-400 text-xs sm:text-sm font-light pt-1 leading-relaxed">
                {productionConfigMissing
                  ? '운영 서버 환경 변수에 ADMIN_TOTP_SECRET이 설정되지 않아 관리자 로그인을 사용할 수 없습니다.'
                  : 'Google Authenticator (Google OTP) 앱에 표시된 6자리 인증 코드를 입력하세요.'}
              </p>
            </div>

            <form onSubmit={handleOtpLoginSubmit} className="space-y-4">
              <div className="space-y-1.5">
                <label className="block text-[11px] font-sans uppercase tracking-[0.15em] text-neutral-400">
                  GOOGLE OTP (6-DIGIT CODE)
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  autoFocus
                  maxLength={6}
                  value={otpCode}
                  onChange={(e) => {
                    setOtpCode(sanitizeOtpInput(e.target.value));
                    if (error) setError(null);
                  }}
                  placeholder="000000"
                  disabled={isCheckingStatus || isVerifying || productionConfigMissing}
                  className="w-full bg-black border border-white/20 px-3.5 py-2.5 text-white font-mono tracking-[0.35em] text-center text-base focus:outline-hidden focus:border-white transition-colors"
                />
              </div>

              {error && (
                <div className="p-3 bg-red-950/30 border border-red-900/60 text-red-400 text-xs font-light tracking-tight">
                  {error}
                </div>
              )}

              <div className="pt-2 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={handleResetAndClose}
                  className="px-4 py-2 border border-neutral-800 hover:border-neutral-600 bg-transparent text-neutral-400 hover:text-white font-sans text-xs uppercase tracking-[0.15em] cursor-pointer transition-colors"
                >
                  CANCEL
                </button>
                <button
                  type="submit"
                  disabled={isVerifying || isCheckingStatus || productionConfigMissing || otpCode.length !== 6}
                  className="px-5 py-2 bg-white text-black hover:bg-neutral-200 disabled:opacity-50 border border-white font-sans text-xs uppercase tracking-[0.15em] font-medium cursor-pointer transition-colors"
                >
                  {isCheckingStatus
                    ? 'CHECKING...'
                    : isVerifying
                    ? 'VERIFYING...'
                    : 'VERIFY & ENTER →'}
                </button>
              </div>
            </form>
          </>
        )}
      </div>
    </div>
  );
}

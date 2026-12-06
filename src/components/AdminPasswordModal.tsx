import { useState, useEffect, FormEvent } from 'react';
import {
  fetchAdminAuthStatus,
  loginAdminWithPassword,
  setupInitialAdminPassword,
} from '../services/adminAuth.ts';

interface AdminPasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess: () => void;
}

export default function AdminPasswordModal({
  isOpen,
  onClose,
  onSuccess,
}: AdminPasswordModalProps) {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [isVerifying, setIsVerifying] = useState(false);
  const [isCheckingStatus, setIsCheckingStatus] = useState(false);
  const [setupRequired, setSetupRequired] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    let cancelled = false;
    setError(null);
    setPassword('');
    setConfirmPassword('');
    setIsCheckingStatus(true);

    fetchAdminAuthStatus()
      .then((status) => {
        if (!cancelled) {
          setSetupRequired(Boolean(status.setupRequired));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setSetupRequired(false);
          setError(
            'Unable to reach the authentication server. Verify that the backend server is running and API_BASE_URL is configured.'
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setIsCheckingStatus(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    setError(null);

    const trimmed = password.trim();
    if (!trimmed) {
      setError('Please enter your password.');
      return;
    }

    if (setupRequired) {
      if (trimmed.length < 6) {
        setError('Password must be at least 6 characters long.');
        return;
      }
      if (trimmed !== confirmPassword.trim()) {
        setError('Passwords do not match.');
        return;
      }
    }

    try {
      setIsVerifying(true);
      if (setupRequired) {
        await setupInitialAdminPassword(trimmed);
      } else {
        await loginAdminWithPassword(trimmed);
      }
      setPassword('');
      setConfirmPassword('');
      onSuccess();
    } catch (err: any) {
      setError(err?.message || 'Incorrect password. Please try again.');
    } finally {
      setIsVerifying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/85 backdrop-blur-sm select-none">
      <div className="bg-[#0A0A0A] border border-white/20 w-full max-w-md p-6 sm:p-8 space-y-6 shadow-2xl shadow-black">
        <div className="space-y-1">
          <div className="font-sans text-[11px] text-neutral-400 uppercase tracking-[0.2em]">
            {setupRequired ? 'INITIAL ADMIN SETUP' : 'SECURITY GATE'}
          </div>
          <h2 className="text-xl sm:text-2xl font-light tracking-tight text-white font-sans">
            {setupRequired ? 'SET ADMIN PASSWORD' : 'ADMIN ACCESS'}
          </h2>
          <p className="text-neutral-400 text-xs sm:text-sm font-light pt-1 leading-relaxed">
            {setupRequired
              ? 'No ADMIN_PASSWORD secret is set in this preview environment yet. Set your curator password once below to unlock the admin console.'
              : 'Enter the administrator password to access the curator console and shared Google Drive archive.'}
          </p>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-1.5">
            <label className="block text-[11px] font-sans uppercase tracking-[0.15em] text-neutral-400">
              {setupRequired ? 'NEW ADMIN PASSWORD' : 'PASSWORD'}
            </label>
            <input
              type="password"
              autoFocus
              value={password}
              onChange={(e) => {
                setPassword(e.target.value);
                if (error) setError(null);
              }}
              placeholder="••••••••"
              disabled={isCheckingStatus || isVerifying}
              className="w-full bg-black border border-white/20 px-3.5 py-2.5 text-white font-light tracking-tight text-sm focus:outline-hidden focus:border-white transition-colors"
            />
          </div>

          {setupRequired && (
            <div className="space-y-1.5">
              <label className="block text-[11px] font-sans uppercase tracking-[0.15em] text-neutral-400">
                CONFIRM PASSWORD
              </label>
              <input
                type="password"
                value={confirmPassword}
                onChange={(e) => {
                  setConfirmPassword(e.target.value);
                  if (error) setError(null);
                }}
                placeholder="••••••••"
                disabled={isCheckingStatus || isVerifying}
                className="w-full bg-black border border-white/20 px-3.5 py-2.5 text-white font-light tracking-tight text-sm focus:outline-hidden focus:border-white transition-colors"
              />
            </div>
          )}

          {error && (
            <div className="p-3 bg-red-950/30 border border-red-900/60 text-red-400 text-xs font-light tracking-tight">
              {error}
            </div>
          )}

          <div className="pt-2 flex items-center justify-end gap-3">
            <button
              type="button"
              onClick={() => {
                setPassword('');
                setConfirmPassword('');
                setError(null);
                onClose();
              }}
              className="px-4 py-2 border border-neutral-800 hover:border-neutral-600 bg-transparent text-neutral-400 hover:text-white font-sans text-xs uppercase tracking-[0.15em] cursor-pointer transition-colors"
            >
              CANCEL
            </button>
            <button
              type="submit"
              disabled={isVerifying || isCheckingStatus}
              className="px-5 py-2 bg-white text-black hover:bg-neutral-200 disabled:opacity-50 border border-white font-sans text-xs uppercase tracking-[0.15em] font-medium cursor-pointer transition-colors"
            >
              {isCheckingStatus
                ? 'CHECKING...'
                : isVerifying
                ? 'VERIFYING...'
                : setupRequired
                ? 'SAVE & ENTER →'
                : 'VERIFY & ENTER →'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

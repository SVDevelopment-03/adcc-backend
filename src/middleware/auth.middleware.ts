import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken, JWTPayload } from '@/utils/jwt.util';
import { normalizeLanguageCode } from '@/utils/localization';
import { rememberUserLanguage } from '@/services/notification-language.service';

/** The mobile app sends its language on every request: keep it for push notifications. */
const rememberAppLanguage = (req: Request, userId?: string): void => {
  const header = req.headers['x-language'];
  if (!header) return;
  rememberUserLanguage(userId, normalizeLanguageCode(header));
};

export interface AuthRequest extends Request {
  user?: JWTPayload;
}

export const authenticate = (req: AuthRequest, res: Response, next: NextFunction): void => {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
      res.status(401).json({
        success: false,
        message: 'No token provided',
      });
      return;
    }

    const decoded = verifyAccessToken(token);

    if (decoded.type === 'Guest' || decoded.role === 'Guest' || decoded.isGuest) {
      req.user = {
        role: 'Guest',
        isGuest: true,
        id: decoded.id ?? `guest_${decoded.uid || 'anonymous'}`,
      };
      return next();
    }

    if (!decoded.id && !decoded.uid) {
      res.status(401).json({
        success: false,
        message: 'Invalid token payload',
      });
      return;
    }

    req.user = {
      ...decoded,
      isGuest: false,
    };
    rememberAppLanguage(req, decoded.id);

    next();
  } catch (error: any) {
    res.status(401).json({
      success: false,
      message: error.message || 'Invalid or expired token',
    });
  }
};

export const optionalAuthenticate = (
  req: AuthRequest,
  _res: Response,
  next: NextFunction
): void => {
  try {
    const token = req.headers.authorization?.split(' ')[1];

    if (!token) {
      next();
      return;
    }

    const decoded = verifyAccessToken(token);

    if (decoded.type === 'Guest' || decoded.role === 'Guest' || decoded.isGuest) {
      req.user = {
        role: 'Guest',
        isGuest: true,
        id: decoded.id ?? `guest_${decoded.uid || 'anonymous'}`,
      };
      return next();
    }

    if (decoded.id || decoded.uid) {
      req.user = {
        ...decoded,
        isGuest: false,
      };
      rememberAppLanguage(req, decoded.id);
    }

    next();
  } catch {
    next();
  }
};

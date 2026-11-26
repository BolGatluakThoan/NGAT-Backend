declare global {
  namespace Express {
    interface Request {
      student?: {
        id: string
        displayName: string
        email: string | null
        phone: string | null
        avatarUrl: string | null
        role: 'student' | 'admin' | 'payment_reviewer'
        accessStatus: 'free' | 'pending_payment' | 'paid' | 'expired'
        accessExpiresAt: string | null
      }
    }
  }
}

export {}

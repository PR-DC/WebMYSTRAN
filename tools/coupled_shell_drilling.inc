      SUBROUTINE ADD_COUPLED_DRILLING_STIFFNESS
! Integrate the shell penalty for rotation about the normal minus in-plane spin.
      REAL(DOUBLE), PARAMETER :: GAUSS = 0.5773502691896258D0
      REAL(DOUBLE) :: SHAPE(4), DR(4), DS(4), R, S, W, DET
      REAL(DOUBLE) :: DXDR, DXDS, DYDR, DYDS, COEFFICIENT
      REAL(DOUBLE) :: PENALTY(6*ELGP), OFFSET_PENALTY(6*ELGP)
      INTEGER(LONG) :: POINT, POINTS, NODE, POS, KC
      IF (K6ROT <= ZERO) RETURN
      COEFFICIENT = 1.0D-6 * SHELL_A(3,3) * K6ROT
      IF (COEFFICIENT <= ZERO) RETURN
      POINTS = ELGP
      DO POINT = 1,POINTS
         IF (ELGP == 4) THEN
            R = MERGE(-GAUSS,GAUSS,MOD(POINT,2) == 1)
            S = MERGE(-GAUSS,GAUSS,POINT <= 2)
            W = ONE
            SHAPE = 0.25D0 * (/ (ONE-R)*(ONE-S), (ONE+R)*(ONE-S), (ONE+R)*(ONE+S), (ONE-R)*(ONE+S) /)
            DR = 0.25D0 * (/ -(ONE-S), ONE-S, ONE+S, -(ONE+S) /)
            DS = 0.25D0 * (/ -(ONE-R), -(ONE+R), ONE+R, ONE-R /)
         ELSE
            SHAPE(1:3) = ONE/6.0D0
            SHAPE(POINT) = TWO/3.0D0
            DR(1:3) = (/ -ONE, ONE, ZERO /)
            DS(1:3) = (/ -ONE, ZERO, ONE /)
            W = ONE/6.0D0
         ENDIF
         DXDR = DOT_PRODUCT(XEL(1:ELGP,1),DR(1:ELGP))
         DXDS = DOT_PRODUCT(XEL(1:ELGP,1),DS(1:ELGP))
         DYDR = DOT_PRODUCT(XEL(1:ELGP,2),DR(1:ELGP))
         DYDS = DOT_PRODUCT(XEL(1:ELGP,2),DS(1:ELGP))
         DET = DXDR*DYDS - DXDS*DYDR
         IF (ABS(DET) <= TINY(DET)) CYCLE
         PENALTY = ZERO
         DO NODE = 1,ELGP
            POS = 6*(NODE-1)
            PENALTY(POS+1) = 0.5D0*(DXDR*DS(NODE) - DXDS*DR(NODE))/DET
            PENALTY(POS+2) = -0.5D0*(DYDS*DR(NODE) - DYDR*DS(NODE))/DET
            PENALTY(POS+6) = SHAPE(NODE)
         ENDDO
         OFFSET_PENALTY = MATMUL(PENALTY,E)
         DO KC = 1,6*ELGP
            KE1(:,KC) = KE1(:,KC) + (COEFFICIENT*W*ABS(DET)*OFFSET_PENALTY(KC))*OFFSET_PENALTY
         ENDDO
      ENDDO
      END SUBROUTINE ADD_COUPLED_DRILLING_STIFFNESS
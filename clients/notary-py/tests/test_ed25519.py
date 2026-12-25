import unittest

from helpers import public_key, sign
from kenwea_notary._ed25519 import _L, _P, _decode, verify

# RFC 8032 section 7.1: secret key, public key, message, signature.
VECTORS = [
    ("9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
     "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a", "",
     "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"),
    ("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
     "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c", "72",
     "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"),
    ("c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
     "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025", "af82",
     "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"),
    ("833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42",
     "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
     "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
     "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704"),
]


class Ed25519(unittest.TestCase):
    def test_rfc_8032_vectors(self):
        for secret, public, message, signature in (map(bytes.fromhex, v) for v in VECTORS):
            self.assertEqual(public_key(secret), public)
            self.assertEqual(sign(secret, message), signature)
            self.assertTrue(verify(public, message, signature))

    def test_any_changed_bit_fails(self):
        _, public, message, signature = map(bytes.fromhex, VECTORS[2])
        flip = lambda b, i: b[:i // 8] + bytes([b[i // 8] ^ 1 << i % 8]) + b[i // 8 + 1:]
        for i in range(0, 512, 37):
            self.assertFalse(verify(public, message, flip(signature, i)))
        for i in range(0, 256, 37):
            self.assertFalse(verify(flip(public, i), message, signature))
        self.assertFalse(verify(public, flip(message, 3), signature))
        self.assertFalse(verify(public, b"", signature))

    def test_an_s_at_or_past_the_group_order_fails(self):
        _, public, message, signature = map(bytes.fromhex, VECTORS[1])
        s = int.from_bytes(signature[32:], "little")
        for other in (s + _L, _L, 2**256 - 1):
            self.assertFalse(verify(public, message, signature[:32] + other.to_bytes(32, "little")))

    def test_wrong_lengths_and_bad_points_fail(self):
        _, public, message, signature = map(bytes.fromhex, VECTORS[1])
        for key, sig in ((public[:-1], signature), (public + b"\0", signature), (b"", signature), (public, signature[:-1]), (public, signature + b"\0"), (public, b"")):
            self.assertFalse(verify(key, message, sig))
        no_point = (2).to_bytes(32, "little")
        for bad in (no_point, _P.to_bytes(32, "little"), (_P + 1).to_bytes(32, "little"), b"\xff" * 32, (1 | 1 << 255).to_bytes(32, "little")):
            self.assertIsNone(_decode(bad))
            self.assertFalse(verify(bad, message, signature))


if __name__ == "__main__":
    unittest.main()

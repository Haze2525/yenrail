<?php

namespace Plugin\YenrailJpyc\Service\Method;

use Eccube\Entity\Master\OrderStatus;
use Eccube\Entity\Order;
use Eccube\Repository\Master\OrderStatusRepository;
use Eccube\Service\Payment\PaymentDispatcher;
use Eccube\Service\Payment\PaymentMethodInterface;
use Eccube\Service\Payment\PaymentResult;
use Eccube\Service\PurchaseFlow\PurchaseContext;
use Eccube\Service\PurchaseFlow\PurchaseFlow;
use Plugin\YenrailJpyc\Service\Config;
use Symfony\Component\Form\FormInterface;
use Symfony\Component\HttpFoundation\RedirectResponse;
use Symfony\Component\Routing\Generator\UrlGeneratorInterface;

/**
 * The payment method. At "注文する" the order is held as 決済処理中 (pending) and the buyer goes to the pay page; it
 * becomes 新規受付 only when the checkout server says its invoice was paid (Service\JpycOrders::settle).
 */
class Jpyc implements PaymentMethodInterface
{
    private $Order;
    private $form;

    public function __construct(
        private PurchaseFlow $shoppingPurchaseFlow,
        private OrderStatusRepository $orderStatusRepository,
        private UrlGeneratorInterface $router,
        private Config $config,
    ) {
    }

    public function verify()
    {
        $result = new PaymentResult();
        $amount = \Plugin\YenrailJpyc\Service\JpycOrders::yen($this->Order->getPaymentTotal());
        if (!$this->config->ready() || $amount === null || $amount === '0') {
            $result->setSuccess(false);
            $result->setErrors(['JPYCでのお支払いは、いまご利用いただけません。']);

            return $result;
        }
        $result->setSuccess(true);

        return $result;
    }

    public function apply()
    {
        $this->shoppingPurchaseFlow->prepare($this->Order, new PurchaseContext());
        $this->Order->setOrderStatus($this->orderStatusRepository->find(OrderStatus::PENDING));
        $dispatcher = new PaymentDispatcher();
        $dispatcher->setResponse(new RedirectResponse($this->router->generate('yenrail_jpyc_pay')));

        return $dispatcher;
    }

    public function checkout()
    {
        // not reached: apply() sends the buyer to the pay page
        $result = new PaymentResult();
        $result->setSuccess(false);

        return $result;
    }

    public function setFormType(FormInterface $form)
    {
        $this->form = $form;

        return $this;
    }

    public function setOrder(Order $Order)
    {
        $this->Order = $Order;

        return $this;
    }
}
